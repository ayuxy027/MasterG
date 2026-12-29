import { getDocumentProxy } from 'unpdf';

export interface PDFPage {
  pageNumber: number;
  text: string;
  extractionMethod: 'text';
}

export class PDFService {
  /**
   * Extract text page by page.
   * Only handles text-based PDFs. Scanned or image PDFs have no text to return.
   */
  async extractTextByPages(filePath: string): Promise<PDFPage[]> {
    try {
      const pdf = await getDocumentProxy(await Bun.file(filePath).bytes());
      const pages: PDFPage[] = [];

      try {
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
          const page = await pdf.getPage(pageNumber);
          const { items } = await page.getTextContent();
          const text = items
            .map((item) => ('str' in item ? item.str : ''))
            .join(' ')
            .trim();
          // Release this page before loading the next one.
          page.cleanup();
          if (text) pages.push({ pageNumber, text, extractionMethod: 'text' });
        }
      } finally {
        await pdf.loadingTask.destroy();
      }

      if (pages.length === 0) {
        throw new Error('No text content found in PDF. The PDF may be image-based (scanned) or corrupted. Please try a text-based PDF.');
      }
      return pages;
    } catch (error) {
      console.error('PDF extraction error:', error);
      throw new Error(`Failed to extract pages from PDF: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
}

export const pdfService = new PDFService();
