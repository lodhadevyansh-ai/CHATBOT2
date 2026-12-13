import { createRequire } from 'module';
const require = createRequire(import.meta.url);

let pdfParseModule;
try {
  pdfParseModule = require('pdf-parse');
} catch (err) {
  console.warn('pdf-parse module load error:', err.message);
}

let mammothModule;
try {
  mammothModule = require('mammoth');
} catch (err) {
  console.warn('mammoth module load error:', err.message);
}

/**
 * Extracts text from PDF buffer using multi-version fallback (v1 function vs v2 PDFParse class)
 * @param {Buffer} buffer 
 * @returns {Promise<string>}
 */
async function extractPdfText(buffer) {
  if (!pdfParseModule) {
    throw new Error('PDF parser dependency is missing');
  }

  // Handle pdf-parse v1 function format
  if (typeof pdfParseModule === 'function') {
    const parsed = await pdfParseModule(buffer);
    return parsed && parsed.text ? parsed.text : '';
  }
  if (typeof pdfParseModule.default === 'function') {
    const parsed = await pdfParseModule.default(buffer);
    return parsed && parsed.text ? parsed.text : '';
  }

  // Handle pdf-parse v2 class format (PDFParse)
  const PDFParseClass = pdfParseModule.PDFParse || (pdfParseModule.default && pdfParseModule.default.PDFParse);
  if (PDFParseClass) {
    const parser = new PDFParseClass({ data: buffer });
    const result = await parser.getText();
    if (typeof result === 'string') return result;
    if (result && typeof result.text === 'string') return result.text;
    return String(result || '');
  }

  throw new Error('Compatible PDF parsing function not found in module');
}

/**
 * Parses an attached file payload (containing base64 data) and returns extracted text or image metadata.
 * @param {Object} attachment - { name, mimeType, data }
 * @returns {Promise<{ name: string, mimeType: string, isImage: boolean, text?: string, base64Data?: string, error?: string }>}
 */
export async function parseAttachment(attachment) {
  if (!attachment) {
    return { name: 'Unknown', mimeType: '', isImage: false, error: 'No attachment provided' };
  }

  const name = attachment.name || 'file';
  const mimeType = attachment.mimeType || attachment.type || '';
  const data = attachment.data;

  if (!data) {
    return { name, mimeType, isImage: false, error: 'Empty file data' };
  }

  // Convert base64 data to Buffer
  const base64Data = typeof data === 'string' && data.includes(',') ? data.split(',')[1] : data;
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(base64Data, 'base64');

  // Check if image
  if ((mimeType && mimeType.startsWith('image/')) || /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(name)) {
    return {
      name,
      mimeType: mimeType || 'image/jpeg',
      isImage: true,
      base64Data: base64Data.toString ? base64Data.toString('base64') : base64Data
    };
  }

  // PDF Document
  if ((mimeType && mimeType.includes('pdf')) || name.toLowerCase().endsWith('.pdf')) {
    try {
      const extractedText = await extractPdfText(buffer);
      return {
        name,
        mimeType: 'application/pdf',
        isImage: false,
        text: extractedText && extractedText.trim() ? extractedText.trim() : 'No extractable text found in PDF.'
      };
    } catch (err) {
      console.error(`Error parsing PDF "${name}":`, err.message);
      return {
        name,
        mimeType: 'application/pdf',
        isImage: false,
        text: `[Error extracting text from PDF file "${name}": ${err.message}]`
      };
    }
  }

  // Word Document (.docx / .doc)
  if (
    (mimeType && (mimeType.includes('word') || mimeType.includes('officedocument'))) ||
    name.toLowerCase().endsWith('.docx') ||
    name.toLowerCase().endsWith('.doc')
  ) {
    try {
      if (!mammothModule || typeof mammothModule.extractRawText !== 'function') {
        throw new Error('Mammoth Word parser not available');
      }
      const result = await mammothModule.extractRawText({ buffer });
      return {
        name,
        mimeType: 'application/docx',
        isImage: false,
        text: result && result.value ? result.value.trim() : 'No extractable text found in Word document.'
      };
    } catch (err) {
      console.error(`Error parsing Word file "${name}":`, err.message);
      return {
        name,
        mimeType: 'application/docx',
        isImage: false,
        text: `[Error extracting text from Word document "${name}": ${err.message}]`
      };
    }
  }

  // Plain Text, Code, JSON, Markdown, CSV, etc.
  try {
    const textContent = buffer.toString('utf-8');
    return {
      name,
      mimeType: mimeType || 'text/plain',
      isImage: false,
      text: textContent.trim()
    };
  } catch (err) {
    return {
      name,
      mimeType: mimeType || 'text/plain',
      isImage: false,
      text: `[Error reading text from file "${name}": ${err.message}]`
    };
  }
}
