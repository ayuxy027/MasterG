import { SUPPORTED_FILE_TYPES } from '../config/constants';
import { pdfService } from './pdf.service';
import { ocrService } from './ocr.service';
import { extractDocxText, extractPptxSlides } from '../utils/office';

type Page = { pageNumber: number; text: string };

/** Cut text without pages of its own into fixed-size ones. */
function paginate(text: string, pageSize: number): Page[] {
    const pages: Page[] = [];
    for (let start = 0; start < text.length; ) {
        let end = start + pageSize;
        // Never cut a surrogate pair in half.
        const last = text.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end++;
        pages.push({ pageNumber: pages.length + 1, text: text.slice(start, end) });
        start = end;
    }
    return pages.length > 0 ? pages : [{ pageNumber: 1, text }];
}

/** Text of a plain text file: UTF-8, or UTF-16 as Windows Notepad saves it. */
async function readText(filePath: string): Promise<string> {
    let bytes = Buffer.from(await Bun.file(filePath).arrayBuffer());
    let encoding = 'utf-8';
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        bytes = bytes.subarray(0, bytes.length - (bytes.length % 2)).swap16();
        encoding = 'utf-16le';
    }
    const text = new TextDecoder(encoding as 'utf-8').decode(bytes);
    // Text has no zero bytes; this is some other file named .txt.
    if (text.slice(0, 8000).includes('\0')) throw new Error('This is not a text file');
    return text;
}

/** An Office file that is not a ZIP: the pre-2007 format, or one with a password. */
async function officeData(filePath: string): Promise<ArrayBuffer> {
    const data = await Bun.file(filePath).arrayBuffer();
    if (data.byteLength >= 4 && new DataView(data).getUint32(0) === 0xd0cf11e0) {
        throw new Error('Old .doc and .ppt files and password protected files cannot be read. Save it as .docx, .pptx or PDF without a password');
    }
    return data;
}

export interface ExtractionResult {
    text: string;
    pageCount: number;
    pages: Page[];
    metadata?: Record<string, any>;
}

/**
 * Universal Text Extractor Service
 * Extracts text from various file formats for RAG indexing
 */
class TextExtractorService {
    /**
     * Extract text from any supported file type
     */
    async extract(filePath: string, mimeType: string): Promise<ExtractionResult> {
        switch (mimeType) {
            case SUPPORTED_FILE_TYPES.PDF:
                return this.extractPDF(filePath);

            case SUPPORTED_FILE_TYPES.TXT:
                return this.extractTXT(filePath);

            case SUPPORTED_FILE_TYPES.DOC:
            case SUPPORTED_FILE_TYPES.DOCX:
                return this.extractDOCX(filePath);

            case SUPPORTED_FILE_TYPES.PPT:
            case SUPPORTED_FILE_TYPES.PPTX:
                return this.extractPPT(filePath);

            case SUPPORTED_FILE_TYPES.JPEG:
            case SUPPORTED_FILE_TYPES.PNG:
            case SUPPORTED_FILE_TYPES.JPG:
            case SUPPORTED_FILE_TYPES.GIF:
            case SUPPORTED_FILE_TYPES.WEBP:
            case 'image/bmp':
            case 'image/svg+xml':
            case 'image/tiff':
            case 'image/x-icon':
            case 'image/avif':
            case 'image/heic':
            case 'image/heif':
                return this.extractImage(filePath);

            default:
                // Check if it's any image type we might have missed
                if (mimeType.startsWith('image/')) {
                    return this.extractImage(filePath);
                }
                throw new Error(`Unsupported file type: ${mimeType}`);
        }
    }

    /**
     * Extract text from PDF
     */
    private async extractPDF(filePath: string): Promise<ExtractionResult> {
        const pages = await pdfService.extractTextByPages(filePath);

        return {
            text: pages.map(p => p.text).join('\n\n'),
            pageCount: pages.length,
            pages: pages.map(p => ({ pageNumber: p.pageNumber, text: p.text })),
        };
    }

    /**
     * Extract text from TXT file
     */
    private async extractTXT(filePath: string): Promise<ExtractionResult> {
        const text = await readText(filePath);
        const pages = paginate(text, 3000);
        return { text, pageCount: pages.length, pages };
    }

    /**
     * Extract text from DOCX
     */
    private async extractDOCX(filePath: string): Promise<ExtractionResult> {
        const text = extractDocxText(await officeData(filePath));
        const pages = paginate(text, 3000);
        return { text, pageCount: pages.length, pages };
    }

    /**
     * Extract text from PPT/PPTX, one page per slide
     */
    private async extractPPT(filePath: string): Promise<ExtractionResult> {
        try {
            const slides = extractPptxSlides(await officeData(filePath));
            const pages = slides.map((text, index) => ({ pageNumber: index + 1, text }));
            return { text: slides.join('\n'), pageCount: pages.length, pages };
        } catch (error: any) {
            console.error('PPT extraction error:', error);
            throw new Error(`PPT extraction failed: ${error.message}`);
        }
    }

    /**
     * Extract text from images using OCR
     */
    private async extractImage(filePath: string): Promise<ExtractionResult> {
        const text = await ocrService.extractText(filePath);

        return {
            text,
            pageCount: 1,
            pages: [{ pageNumber: 1, text }],
        };
    }
}

export const textExtractorService = new TextExtractorService();
