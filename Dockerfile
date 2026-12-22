FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates ffmpeg fonts-dejavu-core qpdf tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --ignore-scripts --include=optional
COPY --chown=node:node . .
RUN install -d -m 0700 -o node -g node /app/.tmp

USER node:node
RUN qpdf --version \
    && /bin/sh -c 'ulimit -v 327680 && exec qpdf --version' \
    && node qpdf-build-check.mjs
ENV TMPDIR=/app/.tmp
RUN node qpdf-build-check.mjs --require-readable \
    && node --input-type=module -e "import { getLinuxVideoCapability } from './review-video-linux.mjs'; if (!(await getLinuxVideoCapability()).available) process.exit(1)" \
    && ANRAN_BUILD_PDF_DIAGNOSTICS=1 node --test --test-concurrency=1

CMD ["node", "server.mjs"]
