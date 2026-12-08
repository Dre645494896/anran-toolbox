import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
#if compiler(>=6.2)
import Speech
#endif
import UniformTypeIdentifiers
import Vision

private let maxDuration = CMTime(seconds: 600, preferredTimescale: 600)
private let baselineStepMs = 1_000
private let windowMs = 30_000
private let maxFrameBytes = 650_000
private let maxAudioBytes = 2_000_000
private let maxTotalAudioBytes = 52_000_000
private let clock = ContinuousClock()

private enum MediaError: String, Error {
    case invalidVideo = "INVALID_VIDEO"
    case videoTooLong = "VIDEO_TOO_LONG"
    case processingFailed = "MEDIA_PROCESSING_FAILED"
}

private struct DisplayFrame: Encodable {
    let timestampMs: Int
    let sampleKind: String
    var ocrText: String?
}

private struct Interval: Encodable {
    let startMs: Int
    var endMs: Int
}

private struct TextEvidence: Encodable {
    let timestampMs: Int
    let ocrText: String
}

private struct SpeechSegment: Encodable {
    let startMs: Int
    let endMs: Int
    let text: String
}

private struct Manifest: Encodable {
    let durationMs: Int
    let hasAudio: Bool
    var audioTrackKnown: Bool? = nil
    var audioTrackCount: Int? = nil
    let scanStepMs = baselineStepMs
    var frames: [DisplayFrame] = []
    var scanCoverage: [Interval] = []
    var ocrEvidence: [TextEvidence] = []
    var ocrFailures: [Int]? = nil
    var audioSegments: [Interval] = []
    var audioFailures: [Interval]? = nil
    var speechSegments: [SpeechSegment] = []
    var speechCoverage: [Interval] = []
    var speechFailures: [Interval]? = nil
    var partialStages: Set<String> = ["scan", "frames"]
}

private struct Picture {
    let image: CGImage
    let time: CMTime
    var timestampMs: Int { ms(time) }
}

private struct Probe {
    let time: CMTime
    let pixels: [UInt8]
}

private struct Change {
    let before: Probe
    let after: Probe
    let score: Double
}

private struct Window {
    let index: Int
    let range: CMTimeRange
}

private enum OCRReading {
    case text(String)
    case failed
}

private func milliseconds(_ value: Int) -> CMTime { CMTime(value: Int64(value), timescale: 1_000) }
private func ms(_ time: CMTime) -> Int { Int((time.seconds * 1_000).rounded()) }

private extension CMTimeRange {
    var hasLength: Bool { isValid && start.isNumeric && duration.isNumeric && duration > .zero }
    var interval: Interval { Interval(startMs: ms(start), endMs: ms(end)) }
}

@MainActor
private func frameGenerator(for asset: AVAsset, size: CGFloat) -> AVAssetImageGenerator {
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: size, height: size)
    return generator
}

@MainActor
private func picture(at target: CMTime, within range: CMTimeRange, from generator: AVAssetImageGenerator) async -> Picture? {
    // The decoder may return a different PTS than the requested time (especially for VFR).
    // Never count a neighboring cell as scanned merely because the decoder returned an image.
    for tolerance in [0, 100, 250, 500] {
        let limit = milliseconds(tolerance)
        generator.requestedTimeToleranceBefore = min(limit, target - range.start)
        generator.requestedTimeToleranceAfter = min(limit, range.end - target)
        let chosen: Picture? = await withCheckedContinuation { continuation in
            generator.generateCGImageAsynchronously(for: target) { image, actualTime, error in
                if let image, error == nil, actualTime.isNumeric, range.containsTime(actualTime) {
                    continuation.resume(returning: Picture(image: image, time: actualTime))
                } else { continuation.resume(returning: nil) }
            }
        }
        if let chosen { return chosen }
    }
    return nil
}

private func fingerprint(_ image: CGImage) -> [UInt8]? {
    // Compare coarse color and composition, not native-size pixels.
    let side = 24
    var pixels = [UInt8](repeating: 0, count: side * side * 4)
    let drawn = pixels.withUnsafeMutableBytes { bytes in
        guard let context = CGContext(data: bytes.baseAddress, width: side, height: side, bitsPerComponent: 8,
                                      bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
        context.interpolationQuality = .medium
        context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
        return true
    }
    return drawn ? pixels : nil
}

private func difference(_ before: [UInt8], _ after: [UInt8]) -> Double {
    var total = 0
    for pixel in stride(from: 0, to: before.count, by: 4) {
        for channel in 0..<3 { total += abs(Int(before[pixel + channel]) - Int(after[pixel + channel])) }
    }
    return Double(total) / (Double(before.count / 4) * 3 * 255)
}

private func boundedText(_ text: String, bytes: Int) -> String {
    guard text.utf8.count > bytes else { return text }
    // Back up to a UTF-8 code point boundary rather than emit a replacement character.
    let prefix = text.utf8.prefix(bytes)
    if let string = String(bytes: prefix, encoding: .utf8) { return string }
    for trim in 1...3 {
        if let string = String(bytes: prefix.dropLast(trim), encoding: .utf8) { return string }
    }
    return ""
}

private func text(in image: CGImage) throws -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    request.minimumTextHeight = 0.015
    try VNImageRequestHandler(cgImage: image).perform([request])
    let lines = (request.results ?? []).prefix(35).compactMap { $0.topCandidates(1).first?.string }
    return boundedText(lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), bytes: 2_000)
}

private func writeJPEG(_ image: CGImage, to target: URL) throws {
    for quality in [0.82, 0.60, 0.38] {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw MediaError.processingFailed
        }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        if CGImageDestinationFinalize(destination), data.length > 0, data.length <= maxFrameBytes {
            try (data as Data).write(to: target, options: .atomic)
            return
        }
    }
    throw MediaError.processingFailed
}

private struct Collector {
    let output: URL
    var manifest: Manifest
    var readings: [Int: OCRReading] = [:]
    var timestamps: Set<Int> = []
    var frameCounts: [Int: Int] = [:]
    var nextCheckpoint = clock.now

    mutating func markAudioFailure(_ segment: Interval) {
        if manifest.audioFailures == nil { manifest.audioFailures = [] }
        manifest.audioFailures?.append(segment)
    }

    mutating func markSpeechFailure(_ segment: Interval) {
        if manifest.speechFailures == nil { manifest.speechFailures = [] }
        manifest.speechFailures?.append(segment)
    }

    mutating func recognize(_ picture: Picture, enabled: Bool) {
        guard enabled, readings[picture.timestampMs] == nil else { return }
        do { readings[picture.timestampMs] = .text(try text(in: picture.image)) }
        catch { readings[picture.timestampMs] = .failed }
    }

    mutating func addCoverage(_ interval: Interval) {
        guard interval.endMs > interval.startMs else { return }
        let lastIndex = manifest.scanCoverage.count - 1
        if lastIndex >= 0, manifest.scanCoverage[lastIndex].endMs == interval.startMs {
            manifest.scanCoverage[lastIndex].endMs = interval.endMs
        } else {
            manifest.scanCoverage.append(interval)
        }
    }

    mutating func addFrame(_ picture: Picture, kind: String, in window: Window) -> Bool {
        let stamp = picture.timestampMs
        guard stamp / windowMs == window.index, !timestamps.contains(stamp),
              frameCounts[window.index, default: 0] < 4 else { return false }
        do {
            try writeJPEG(picture.image, to: output.appendingPathComponent("frame-\(manifest.frames.count).jpg"))
            timestamps.insert(stamp)
            frameCounts[window.index, default: 0] += 1
            manifest.frames.append(DisplayFrame(timestampMs: stamp, sampleKind: kind))
            return true
        } catch { return false }
    }

    func snapshot() -> Manifest {
        var result = manifest
        var previous: String?
        var previousWindow: Int?
        var errors: [Int] = []
        for stamp in readings.keys.sorted() {
            let window = stamp / windowMs
            if previousWindow != window { previous = nil; previousWindow = window }
            switch readings[stamp] {
            case .text(let recognized):
                let normalized = recognized.split(whereSeparator: \.isWhitespace).joined(separator: " ")
                if !normalized.isEmpty, previous != normalized {
                    result.ocrEvidence.append(TextEvidence(timestampMs: stamp, ocrText: recognized))
                }
                previous = normalized
            case .failed:
                errors.append(stamp)
                previous = nil
            case nil: break
            }
        }
        if !errors.isEmpty { result.ocrFailures = errors }
        for index in result.frames.indices {
            if case .text(let recognized) = readings[result.frames[index].timestampMs], !recognized.isEmpty {
                result.frames[index].ocrText = recognized
            }
        }
        return result
    }

    mutating func checkpoint(force: Bool = false) {
        guard force || clock.now >= nextCheckpoint else { return }
        nextCheckpoint = clock.now.advanced(by: .seconds(2))
        // Completed files are committed before the manifest. A hard timeout can recover
        // this snapshot without claiming unfinished work or reading half-written files.
        if let data = try? JSONEncoder().encode(snapshot()) {
            try? data.write(to: output.appendingPathComponent("manifest.json"), options: .atomic)
        }
    }
}

@MainActor
private func addUniform(_ target: CMTime, window: Window, generator: AVAssetImageGenerator, collector: inout Collector) async -> Bool {
    guard let chosen = await picture(at: target, within: window.range, from: generator) else { return false }
    return collector.addFrame(chosen, kind: "uniform", in: window)
}

@MainActor
private func scanVideo(asset: AVAsset, range: CMTimeRange, includeOCR: Bool, frameDeadline: ContinuousClock.Instant,
                       scanDeadline: ContinuousClock.Instant, collector: inout Collector) async {
    let windows = (0..<Int(ceil(range.end.seconds / 30))).compactMap { index -> Window? in
        let limit = CMTimeRange(start: milliseconds(index * windowMs), duration: milliseconds(windowMs))
        let clipped = range.intersection(limit)
        return clipped.hasLength ? Window(index: index, range: clipped) : nil
    }
    let full = frameGenerator(for: asset, size: 1_280)
    // Seed the whole timeline before potentially expensive scanning and OCR. Two uniform
    // slots per window leave room for up to two change representatives (or uniform fill).
    let seedDeadline = min(frameDeadline, clock.now.advanced(by: .seconds(28)))
    var seedFailures = false
    for slot in 0..<2 {
        for (index, window) in windows.enumerated() {
            guard clock.now < seedDeadline else { seedFailures = true; break }
            let length = window.range.duration.seconds
            let offset: Double
            if slot == 0 {
                offset = index == 0 ? min(0.12, length * 0.2) : length * 0.24
            } else {
                offset = index == windows.count - 1 ? length - min(0.12, length * 0.2) : length * 0.76
            }
            // Restrict endpoint requests to their own seconds when possible; otherwise
            // an image generator is allowed to return an early keyframe instead of the tail.
            let target = window.range.start + CMTime(seconds: offset, preferredTimescale: 60_000)
            let neighborhood = CMTimeRange(start: target - milliseconds(350), duration: milliseconds(700))
            let near = Window(index: window.index, range: window.range.intersection(neighborhood))
            let added = await addUniform(target, window: near, generator: full, collector: &collector)
            if !added, slot == 0 || length >= 1 { seedFailures = true }
            collector.checkpoint()
        }
        collector.checkpoint(force: true)
    }

    // Bounded small image generation avoids decoding *all* frames of long 4K/high-FPS
    // assets. AVFoundation supplies orientation and actual PTS for both passes.
    let scan = frameGenerator(for: asset, size: includeOCR ? 768 : 64)
    let baselineStart = Int(floor(range.start.seconds)) * baselineStepMs
    let baselineEnd = Int(ceil(range.end.seconds)) * baselineStepMs
    var previous: Probe?
    var changes: [Int: [Change]] = [:]
    var scanComplete = true
    for startMs in stride(from: baselineStart, to: baselineEnd, by: baselineStepMs) {
        guard clock.now < scanDeadline else { scanComplete = false; break }
        let cell = range.intersection(CMTimeRange(start: milliseconds(startMs), duration: milliseconds(baselineStepMs)))
        guard cell.hasLength else { continue }
        let midpoint = cell.start + CMTimeMultiplyByRatio(cell.duration, multiplier: 1, divisor: 2)
        guard let chosen = await picture(at: midpoint, within: cell, from: scan), let pixels = fingerprint(chosen.image) else {
            scanComplete = false
            previous = nil
            continue
        }
        let current = Probe(time: chosen.time, pixels: pixels)
        if let previous {
            let score = difference(previous.pixels, current.pixels)
            if score >= 0.055 { changes[chosen.timestampMs / windowMs, default: []].append(Change(before: previous, after: current, score: score)) }
        }
        previous = current
        collector.recognize(chosen, enabled: includeOCR)
        collector.addCoverage(cell.interval)
        collector.checkpoint()
    }
    if scanComplete { collector.manifest.partialStages.remove("scan") }
    collector.checkpoint(force: true)

    // Refine the strongest coarse changes at 1/4 steps without falsely extending the
    // baseline grid coverage. Render one image on the stronger side of each cut.
    var frameWorkComplete = !seedFailures
    for window in windows {
        guard clock.now < frameDeadline else { frameWorkComplete = false; break }
        let strongest = (changes[window.index] ?? []).sorted { $0.score > $1.score }
        var chosenTimes: [CMTime] = []
        for change in strongest.prefix(4) {
            guard chosenTimes.count < 2, collector.frameCounts[window.index, default: 0] < 4 else { break }
            guard clock.now < frameDeadline else { frameWorkComplete = false; break }
            let gap = change.after.time - change.before.time
            let step = CMTimeMultiplyByRatio(gap, multiplier: 1, divisor: 4)
            var probes = [change.before]
            for index in 1...3 {
                guard clock.now < frameDeadline else { frameWorkComplete = false; break }
                let target = change.before.time + CMTimeMultiply(step, multiplier: Int32(index))
                let neighborhood = CMTimeRange(start: target - milliseconds(95), duration: milliseconds(190)).intersection(window.range)
                if neighborhood.hasLength, neighborhood.containsTime(target),
                   let chosen = await picture(at: target, within: neighborhood, from: scan), let pixels = fingerprint(chosen.image),
                   chosen.time > (probes.last?.time ?? change.before.time), chosen.time < change.after.time {
                    collector.recognize(chosen, enabled: includeOCR)
                    probes.append(Probe(time: chosen.time, pixels: pixels))
                }
            }
            probes.append(change.after)
            let afterCut = zip(probes, probes.dropFirst()).max {
                difference($0.0.pixels, $0.1.pixels) < difference($1.0.pixels, $1.1.pixels)
            }?.1.time ?? change.after.time
            guard window.range.containsTime(afterCut),
                  !chosenTimes.contains(where: { abs(($0 - afterCut).seconds) < 0.55 }),
                  !collector.timestamps.contains(where: { abs($0 - ms(afterCut)) < 160 }) else { continue }
            let neighborhood = CMTimeRange(start: afterCut, duration: milliseconds(230)).intersection(window.range)
            if let chosen = await picture(at: afterCut, within: neighborhood, from: full),
               collector.addFrame(chosen, kind: "change", in: window) {
                chosenTimes.append(chosen.time)
            } else { frameWorkComplete = false }
            collector.checkpoint()
        }
        // Smooth sections receive a centered third point rather than fabricated cuts.
        if collector.frameCounts[window.index, default: 0] < 3, window.range.duration.seconds >= 2,
           clock.now < frameDeadline {
            let midpoint = window.range.start + CMTimeMultiplyByRatio(window.range.duration, multiplier: 1, divisor: 2)
            let neighborhood = CMTimeRange(start: midpoint - milliseconds(400), duration: milliseconds(800))
            let near = Window(index: window.index, range: window.range.intersection(neighborhood))
            if !(await addUniform(midpoint, window: near, generator: full, collector: &collector)) { frameWorkComplete = false }
        }
        collector.checkpoint()
    }
    if frameWorkComplete { collector.manifest.partialStages.remove("frames") }
    collector.checkpoint(force: true)
}

@MainActor
private func audioClips(track: AVAssetTrack, duration: CMTime) async throws -> [CMTimeRange] {
    let assetRange = CMTimeRange(start: .zero, duration: duration)
    let segments = try await track.load(.segments)
    let ranges: [CMTimeRange]
    if segments.isEmpty {
        ranges = [try await track.load(.timeRange).intersection(assetRange)]
    } else {
        ranges = segments.filter { !$0.isEmpty }.map { assetRange.intersection($0.timeMapping.target) }
    }
    var merged: [CMTimeRange] = []
    for range in ranges.filter(\.hasLength).sorted(by: { $0.start < $1.start }) {
        if let last = merged.last, range.start <= last.end {
            merged[merged.count - 1] = CMTimeRange(start: last.start, end: max(last.end, range.end))
        } else { merged.append(range) }
    }
    // Every nonempty audio span is partitioned, including a delayed start or short tail.
    let clipLimit = CMTime(value: 25, timescale: 1)
    var clips: [CMTimeRange] = []
    for span in merged {
        var start = span.start
        while start < span.end {
            let end = min(span.end, start + clipLimit)
            if ms(end) > ms(start) { clips.append(CMTimeRange(start: start, end: end)) }
            start = end
        }
    }
    return clips
}

@MainActor
private func extractAudio(track: AVAssetTrack, range: CMTimeRange, to target: URL) async throws -> Int {
    // Export the chosen track only; do not accidentally mix an alternate language track.
    let composition = AVMutableComposition()
    guard let audio = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
        throw MediaError.processingFailed
    }
    try audio.insertTimeRange(range, of: track, at: .zero)
    guard let exporter = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetAppleM4A) else {
        throw MediaError.processingFailed
    }
    try await exporter.export(to: target, as: .m4a)
    guard let bytes = try target.resourceValues(forKeys: [.fileSizeKey]).fileSize,
          bytes > 0, bytes <= maxAudioBytes else { throw MediaError.processingFailed }
    return bytes
}

#if compiler(>=6.2)
@available(macOS 26, *)
private func transcribe(_ segment: Interval, at url: URL, locale: Locale, byteBudget: Int) async throws -> [SpeechSegment] {
    let audio = try AVAudioFile(forReading: url)
    let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [])
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    async let results: [SpeechSegment] = {
        var segments: [SpeechSegment] = []
        var remaining = byteBudget
        var previous: (start: Int, end: Int, text: String)?
        for try await result in transcriber.results {
            guard result.isFinal, result.range.start.isNumeric, result.range.end.isNumeric else { continue }
            let offset = segment.startMs
            // Clamp to the source clip; the exported audio file starts at time zero.
            let length = milliseconds(segment.endMs - offset)
            let start = offset + ms(min(length, max(.zero, result.range.start)))
            let end = offset + ms(min(length, max(.zero, result.range.end)))
            let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
            guard start < end, !text.isEmpty else { continue }
            if let previous, previous.start == start, previous.end == end, previous.text == text { continue }
            remaining -= text.utf8.count + 100
            guard remaining >= 0 else { throw MediaError.processingFailed }
            previous = (start, end, text)
            segments.append(SpeechSegment(startMs: start, endMs: end, text: text))
        }
        return segments.sorted { $0.startMs < $1.startMs }
    }()
    do {
        try await analyzer.start(inputAudioFile: audio, finishAfterFile: true)
        return try await results
    } catch {
        await analyzer.cancelAndFinishNow()
        throw error
    }
}
#endif

@MainActor
private func process(input: URL, output: URL, includeAudio: Bool, includeOCR: Bool, includeSpeech: Bool,
                     deadline: ContinuousClock.Instant) async throws -> Manifest {
    let asset = AVURLAsset(url: input, options: [
        AVURLAssetPreferPreciseDurationAndTimingKey: true,
        AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
    ])
    let duration: CMTime
    let videoRange: CMTimeRange
    do {
        duration = try await asset.load(.duration)
        guard duration.isNumeric, duration > .zero else { throw MediaError.invalidVideo }
        guard duration <= maxDuration else { throw MediaError.videoTooLong }
        guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw MediaError.invalidVideo }
        videoRange = try await track.load(.timeRange).intersection(CMTimeRange(start: .zero, duration: duration))
        guard videoRange.hasLength else { throw MediaError.invalidVideo }
    } catch let error as MediaError { throw error }
    catch { throw MediaError.invalidVideo }

    let audioTracks = try? await asset.loadTracks(withMediaType: .audio)
    let audioTrack = audioTracks?.first
    var collector = Collector(output: output, manifest: Manifest(durationMs: max(1, ms(duration)), hasAudio: audioTrack != nil))
    if audioTracks == nil { collector.manifest.audioTrackKnown = false }
    if let count = audioTracks?.count, count > 1 { collector.manifest.audioTrackCount = count }
    if audioTrack != nil || audioTracks == nil {
        if includeAudio { collector.manifest.partialStages.insert("audio") }
        if includeSpeech { collector.manifest.partialStages.insert("speech") }
    }
    var speechLocale: Locale?
    #if compiler(>=6.2)
    if includeSpeech, audioTrack != nil, #available(macOS 26, *),
       let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "zh-CN")),
       await SpeechTranscriber.installedLocales.contains(locale) {
        speechLocale = locale
    }
    #endif
    let needsAudio = audioTrack != nil && (includeAudio || speechLocale != nil)
    if needsAudio { collector.manifest.partialStages.insert("audio") }
    // Reserve time for the requested audio stage, but never claim its remaining tail if
    // an expensive export or native Speech call uses up the deadline.
    let work = clock.now.duration(to: deadline)
    let audioReserve = needsAudio ? min(.seconds(65), work / (speechLocale != nil ? 2 : 4)) : .zero
    let frameDeadline = deadline - audioReserve
    let scanDeadline = frameDeadline - min(.seconds(10), work / 8)
    await scanVideo(asset: asset, range: videoRange, includeOCR: includeOCR, frameDeadline: frameDeadline,
                    scanDeadline: scanDeadline, collector: &collector)

    if let track = audioTrack, needsAudio {
        do {
            let clips = try await audioClips(track: track, duration: duration)
            var speechBytes = 512_000
            var audioBytes = maxTotalAudioBytes
            for clip in clips {
                let segment = clip.interval
                guard clock.now < deadline else {
                    collector.markAudioFailure(segment)
                    if speechLocale != nil { collector.markSpeechFailure(segment) }
                    continue
                }
                // Write to a scratch path first so the previous checkpoint always points
                // to completed files, even if the process is killed during export.
                let source = output.appendingPathComponent("speech-input.m4a")
                defer { try? FileManager.default.removeItem(at: source) }
                let bytes: Int
                do {
                    bytes = try await extractAudio(track: track, range: clip, to: source)
                } catch {
                    collector.markAudioFailure(segment)
                    if speechLocale != nil { collector.markSpeechFailure(segment) }
                    collector.checkpoint()
                    continue
                }
                var speechSource = source
                if includeAudio {
                    do {
                        guard audioBytes >= bytes else { throw MediaError.processingFailed }
                        let filename = "audio-\(collector.manifest.audioSegments.count).m4a"
                        let retained = output.appendingPathComponent(filename)
                        try FileManager.default.moveItem(at: source, to: retained)
                        collector.manifest.audioSegments.append(segment)
                        audioBytes -= bytes
                        speechSource = retained
                    } catch { collector.markAudioFailure(segment) }
                }
                collector.checkpoint()
                #if compiler(>=6.2)
                if #available(macOS 26, *), let speechLocale {
                    do {
                        guard clock.now < deadline, speechBytes > 0 else { throw MediaError.processingFailed }
                        let transcript = try await transcribe(segment, at: speechSource, locale: speechLocale, byteBudget: speechBytes)
                        speechBytes -= transcript.reduce(0) { $0 + $1.text.utf8.count + 100 }
                        collector.manifest.speechSegments.append(contentsOf: transcript)
                        collector.manifest.speechCoverage.append(segment)
                    } catch { collector.markSpeechFailure(segment) }
                }
                #endif
                collector.checkpoint()
            }
            if collector.manifest.audioFailures == nil { collector.manifest.partialStages.remove("audio") }
            if speechLocale != nil, collector.manifest.speechFailures == nil { collector.manifest.partialStages.remove("speech") }
        } catch { /* The unfinished audio/speech stages stay in partialStages. */ }
    }
    collector.checkpoint(force: true)
    let result = collector.snapshot()
    if result.frames.isEmpty, result.scanCoverage.isEmpty, clock.now < deadline { throw MediaError.invalidVideo }
    return result
}

let arguments = CommandLine.arguments
let budgetMs = arguments.count == 7 ? Int(arguments[6]) : 160_000
// Accept the original direct CLI shape as well as a wrapper-supplied remaining budget.
guard arguments.count == 6 || arguments.count == 7, let budgetMs, (1...170_000).contains(budgetMs) else { exit(2) }
do {
    let manifest = try await process(input: URL(fileURLWithPath: arguments[1]),
                                     output: URL(fileURLWithPath: arguments[2], isDirectory: true),
                                     includeAudio: arguments[3] == "1", includeOCR: arguments[4] == "1",
                                     includeSpeech: arguments[5] == "1", deadline: clock.now.advanced(by: .milliseconds(budgetMs)))
    try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(manifest))
} catch {
    let code = (error as? MediaError ?? .processingFailed).rawValue
    try? FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(["error": code]))
    exit(1)
}
