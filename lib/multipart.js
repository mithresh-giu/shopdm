const Busboy = require('busboy');
const { AppError } = require('./errors');

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

function detectImageMimeFromMagicBytes(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function parseMultipartImages(reqCtx, { maxUploadMb = 5, maxUploadFiles = 5 } = {}) {
  const headers = reqCtx.headers || {};
  const contentType = headers['content-type'] || headers['Content-Type'] || '';
  if (!String(contentType).toLowerCase().includes('multipart/form-data')) {
    return Promise.reject(new AppError(400, 'INVALID_CONTENT_TYPE', 'Expected multipart/form-data upload.'));
  }

  const maxBytes = maxUploadMb * 1024 * 1024;
  const rawBuffer = Buffer.isBuffer(reqCtx.rawBody)
    ? reqCtx.rawBody
    : Buffer.from(String(reqCtx.body || ''), reqCtx.isBase64Encoded ? 'base64' : 'utf8');

  if (rawBuffer.length > 4 * 1024 * 1024 + 16384) {
    return Promise.reject(new AppError(413,'UPLOAD_TOO_LARGE','Choose screenshots under 4 MB combined.'));
  }
  let total = 0;
  return new Promise((resolve, reject) => {
    const files = [];
    const fields = {};
    let rejected = false;

    const fail = (err) => {
      if (rejected) return;
      rejected = true;
      reject(err);
    };

    const busboy = Busboy({
      headers: { 'content-type': contentType },
      limits: { fileSize: maxBytes, files: maxUploadFiles }
    });

    busboy.on('field', (name, val) => {
      fields[name] = val;
    });

    busboy.on('file', (fieldName, stream, info) => {
      if (fieldName !== 'images' && fieldName !== 'image') {
        stream.resume();
        return fail(new AppError(400, 'INVALID_UPLOAD_FIELD', 'Upload images using the "images" field.'));
      }
      if (!ALLOWED_MIME.has(info.mimeType)) {
        stream.resume();
        return fail(new AppError(400, 'INVALID_FILE_TYPE', 'Only JPEG, PNG, and WEBP screenshots are allowed.'));
      }

      const chunks = [];
      let size = 0;
      let truncated = false;

      stream.on('data', (chunk) => {
        size += chunk.length;
        total += chunk.length;
        if (total > 4 * 1024 * 1024) return fail(new AppError(413,'UPLOAD_TOO_LARGE','Choose screenshots under 4 MB combined.'));
        if (size > maxBytes) {
          truncated = true;
          return;
        }
        chunks.push(chunk);
      });

      stream.on('limit', () => {
        truncated = true;
      });

      stream.on('end', () => {
        if (rejected) return;
        if (truncated) {
          return fail(new AppError(413, 'FILE_TOO_LARGE', `Screenshot exceeds ${maxUploadMb} MB limit.`));
        }
        const buffer = Buffer.concat(chunks);
        const detectedMime = detectImageMimeFromMagicBytes(buffer);
        if (!detectedMime || detectedMime !== info.mimeType || !ALLOWED_MIME.has(detectedMime)) {
          return fail(new AppError(400, 'INVALID_IMAGE_FILE', 'File content is not a valid JPEG, PNG, or WEBP image.'));
        }
        files.push({
          mimeType: detectedMime,
          base64: buffer.toString('base64'),
          size: buffer.length
        });
      });
    });

    busboy.on('filesLimit', () => {
      fail(new AppError(400, 'UPLOAD_LIMIT_EXCEEDED', `Maximum ${maxUploadFiles} screenshots allowed per extraction.`));
    });

    busboy.on('error', (err) => {
      fail(new AppError(400, 'UPLOAD_ERROR', 'Could not parse uploaded screenshot.'));
    });

    busboy.on('finish', () => {
      if (rejected) return;
      if (files.length === 0) {
        return fail(new AppError(400, 'NO_IMAGE', 'Please attach 1 to 5 PNG, JPEG, or WEBP screenshots.'));
      }
      resolve({ files, fields });
    });

    busboy.end(rawBuffer);
  });
}

module.exports = { detectImageMimeFromMagicBytes, parseMultipartImages };
