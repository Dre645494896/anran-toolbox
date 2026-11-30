import CoreGraphics
import Darwin
import Foundation
import PDFKit
import Vision

private let pageLimit = 120
private let fileByteLimit = 100 * 1024 * 1024
private let pageTextByteLimit = 64 * 1024
private let maxRasterEdge: CGFloat = 3_072
private let maxRasterPixels: CGFloat = 7_500_000

// Exit codes are the private interface to the Node wrapper. Do not print errors
// from the OS/frameworks: they can contain a local filename or document data.
private enum Failure: Int32, Error {
    case invalidArguments = 20
    case unavailable = 21
    case invalidPDF = 22
    case pageLimit = 23
    case pageFailed = 24
    case outputLimit = 25
}

private struct PageResult: Encodable {
    let page: Int
    let total: Int
    let text: String
}

@available(macOS 13, *)
private func makeRequest() throws -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    request.revision = VNRecognizeTextRequestRevision3
    request.recognitionLevel = .accurate
    let languages = ["zh-Hans", "en-US"]
    let supported = try request.supportedRecognitionLanguages()
    guard languages.allSatisfy(supported.contains) else { throw Failure.unavailable }
    request.recognitionLanguages = languages
    request.usesLanguageCorrection = true
    return request
}

private func rasterize(_ page: PDFPage) throws -> CGImage {
    guard let reference = page.pageRef else { throw Failure.pageFailed }
    let bounds = reference.getBoxRect(.cropBox)
    let swapped = reference.rotationAngle % 180 != 0
    let width = swapped ? bounds.height : bounds.width
    let height = swapped ? bounds.width : bounds.height
    // The aspect-ratio check also bounds intermediate arithmetic for corrupt boxes.
    guard bounds.minX.isFinite, bounds.minY.isFinite,
          width.isFinite, height.isFinite, width > 0, height > 0,
          min(width, height) / max(width, height) >= 1 / maxRasterEdge else {
        throw Failure.pageFailed
    }
    let aspect = min(width, height) / max(width, height)
    let longEdge = min(maxRasterEdge, (maxRasterPixels / aspect).squareRoot())
    let longestSide = max(width, height)
    let pixelWidth = max(1, Int(longEdge * (width / longestSide)))
    let pixelHeight = max(1, Int(longEdge * (height / longestSide)))
    guard let context = CGContext(
        data: nil, width: pixelWidth, height: pixelHeight, bitsPerComponent: 8,
        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else { throw Failure.pageFailed }

    let target = CGRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight)
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(target)
    context.clip(to: target)
    context.interpolationQuality = .high
    context.concatenate(reference.getDrawingTransform(.cropBox, rect: target, rotate: 0,
                                                       preserveAspectRatio: true))
    context.drawPDFPage(reference)
    guard let image = context.makeImage() else { throw Failure.pageFailed }
    return image
}

@available(macOS 13, *)
private func recognize(_ page: PDFPage, with request: VNRecognizeTextRequest) throws -> String {
    let image = try rasterize(page)
    try VNImageRequestHandler(cgImage: image, orientation: .up).perform([request])
    var text = ""
    var bytes = 0
    for observation in request.results ?? [] {
        guard let line = observation.topCandidates(1).first?.string, !line.isEmpty else { continue }
        let extra = line.utf8.count + (bytes == 0 ? 0 : 1)
        guard extra <= pageTextByteLimit - bytes else { throw Failure.outputLimit }
        if bytes != 0 { text.append("\n") }
        text.append(line)
        bytes += extra
    }
    return text
}

@available(macOS 13, *)
private func run() throws {
    let args = CommandLine.arguments
    if args.count == 2, args[1] == "--probe" {
        _ = try makeRequest()
        return
    }
    guard args.count == 3, args[1] == "--ocr", args[2].hasPrefix("/") else {
        throw Failure.invalidArguments
    }
    let url = URL(fileURLWithPath: args[2], isDirectory: false)
    let info = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard info.isRegularFile == true, let size = info.fileSize, size > 0, size <= fileByteLimit,
          let pdf = PDFDocument(url: url), !pdf.isLocked, pdf.pageCount > 0 else {
        throw Failure.invalidPDF
    }
    let total = pdf.pageCount
    guard total <= pageLimit else { throw Failure.pageLimit }

    let request = try makeRequest()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    for index in 0 ..< total {
        try autoreleasepool {
            guard let page = pdf.page(at: index) else { throw Failure.pageFailed }
            let text = try recognize(page, with: request)
            var record = try encoder.encode(PageResult(page: index + 1, total: total, text: text))
            record.append(0x0a)
            try FileHandle.standardOutput.write(contentsOf: record)
        }
    }
}

if #available(macOS 13, *) {
    do {
        try run()
    } catch let error as Failure {
        exit(error.rawValue)
    } catch {
        exit(Failure.pageFailed.rawValue)
    }
} else {
    exit(Failure.unavailable.rawValue)
}
