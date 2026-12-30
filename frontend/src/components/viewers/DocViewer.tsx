import React, { useState, useEffect, useRef, useCallback } from 'react';

// Import PDFViewer for displaying converted PPT previews
import PDFViewer from './PDFViewer';
import { sanitizeDocx } from './sanitizeDocx';

interface DocViewerProps {
    url: string;
    fileName: string;
}

/**
 * Document Viewer Component
 * - DOCX: Uses docx-preview library for native rendering
 * - PPT/PPTX: 
 *   1. Tries to load converted PDF preview (if LibreOffice was available)
 *   2. Falls back to extracted text preview
 * - DOC: Falls back to download option
 */
const DocViewer: React.FC<DocViewerProps> = ({ url, fileName }) => {
    const ext = fileName.toLowerCase().split('.').pop() || '';
    const [isLoading, setIsLoading] = useState(ext === 'docx' || ext === 'pptx' || ext === 'ppt');
    const [error, setError] = useState<string | null>(
        ext === 'doc' ? 'Legacy .doc format requires Microsoft Word. Please download the file.' : null
    );
    const [textContent, setTextContent] = useState<string | null>(null);
    const [previewPdfUrl, setPreviewPdfUrl] = useState<string | null>(null);
    const [docxBlob, setDocxBlob] = useState<Blob | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    const fetchTextContent = useCallback(async (signal: AbortSignal) => {
        try {
            const [baseUrl, queryParams = ''] = url.split('?');
            const response = await fetch(`${baseUrl}/text?${queryParams}`, { signal });

            if (response.ok) {
                const data = await response.json();
                if (data.success && data.content) {
                    setTextContent(data.content);
                    setIsLoading(false);
                    return;
                }
            }

            setError('Preview not available for this document type. Please download to view.');
        } catch (err: unknown) {
            if (signal.aborted) return;
            console.error('Text content fetch error:', err);
            setError('Could not load document preview');
        }
        setIsLoading(false);
    }, [url]);

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;

        /** PPT: use the converted PDF preview if there is one, else the extracted text. */
        const tryPdfPreview = async () => {
            try {
                // Build preview URL: /api/files/{fileId}/preview?...
                const [baseUrl, queryParams = ''] = url.split('?');
                const previewUrl = `${baseUrl}/preview?${queryParams}`;

                const response = await fetch(previewUrl, { method: 'HEAD', signal });
                if (response.ok) {
                    setPreviewPdfUrl(previewUrl);
                    setIsLoading(false);
                    return;
                }
            } catch (err: unknown) {
                if (signal.aborted) return;
                console.error('Preview check error:', err);
            }
            await fetchTextContent(signal);
        };

        const fetchDocx = async () => {
            try {
                const response = await fetch(url, { signal });
                if (!response.ok) throw new Error('Failed to fetch document');
                setDocxBlob(await response.blob());
            } catch (err: unknown) {
                if (signal.aborted) return;
                console.error('DOCX render error:', err);
                setError(err instanceof Error ? err.message : 'Failed to render document');
                setIsLoading(false);
            }
        };

        if (ext === 'docx') {
            fetchDocx();
        } else if (ext === 'pptx' || ext === 'ppt') {
            tryPdfPreview();
        }

        return () => controller.abort();
    }, [url, ext, fetchTextContent]);

    // Rendering needs the container in the DOM, so it runs as its own step after the fetch.
    useEffect(() => {
        const container = containerRef.current;
        if (!docxBlob || !container) return;
        const controller = new AbortController();

        (async () => {
            let docxPreview: typeof import('docx-preview');
            try {
                docxPreview = await import('docx-preview');
            } catch (importError: unknown) {
                console.error('docx-preview not available:', importError);
                await fetchTextContent(controller.signal);
                return;
            }
            if (controller.signal.aborted) return;

            try {
                const options = {
                    className: 'docx-preview',
                    inWrapper: true,
                    ignoreWidth: false,
                    ignoreHeight: false,
                    ignoreFonts: false,
                    breakPages: true,
                    debug: false,
                    // Data URLs, not object URLs: the library never revokes the ones it creates.
                    useBase64URL: true,
                    // Embedded HTML would be shown in a frame that runs its scripts.
                    renderAltChunks: false,
                };
                const parsed = await docxPreview.parseAsync(docxBlob, options);
                sanitizeDocx(parsed);
                if (controller.signal.aborted) return;
                await docxPreview.renderDocument(parsed, container, undefined, options);
            } catch (err: unknown) {
                if (controller.signal.aborted) return;
                console.error('DOCX render error:', err);
                setError(err instanceof Error ? err.message : 'Failed to render document');
            }
            if (!controller.signal.aborted) setIsLoading(false);
        })();

        return () => controller.abort();
    }, [docxBlob, fetchTextContent]);

    // Loading state
    if (isLoading && !docxBlob) {
        return (
            <div className="h-full flex items-center justify-center bg-gray-50">
                <div className="text-center">
                    <div className="w-12 h-12 border-4 border-orange-400 border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
                    <p className="text-gray-600">Loading {ext.toUpperCase()} document...</p>
                    <p className="text-sm text-gray-500 mt-2">This may take a moment</p>
                </div>
            </div>
        );
    }

    // PDF Preview available (converted from PPT)
    if (previewPdfUrl) {
        return (
            <div className="h-full">
                {/* PDF Viewer - no header since modal provides one */}
                <PDFViewer key={previewPdfUrl} url={previewPdfUrl} fileName={`${fileName}.pdf`} />
            </div>
        );
    }

    // Error state with download option
    if (error) {
        return (
            <div className="h-full flex items-center justify-center bg-gray-50">
                <div className="text-center p-6 max-w-md">
                    <div className="w-16 h-16 mx-auto mb-4 bg-orange-100 rounded-full flex items-center justify-center">
                        <svg className="w-8 h-8 text-orange-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                        </svg>
                    </div>
                    <p className="text-gray-700 font-medium mb-2">{error}</p>
                    <a
                        href={url}
                        download={fileName}
                        className="inline-flex items-center gap-2 px-6 py-3 bg-orange-400 text-white rounded-lg hover:bg-orange-500 transition-colors"
                    >
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                        </svg>
                        Download {fileName}
                    </a>
                </div>
            </div>
        );
    }

    // PPT/Text content view (fallback when no PDF preview)
    if (textContent) {
        return (
            <div className="h-full flex flex-col bg-white overflow-auto">
                {/* Content - no header since modal provides one */}
                <div className="flex-1 p-6 bg-gray-50">
                    <div className="max-w-4xl mx-auto bg-white rounded-lg shadow-sm p-8">
                        <div className="prose prose-lg max-w-none">
                            {textContent.split('\n\n').map((paragraph, idx) => (
                                <p key={idx} className="text-gray-700 mb-4 whitespace-pre-wrap leading-relaxed">
                                    {paragraph}
                                </p>
                            ))}
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    // DOCX rendered view
    return (
        <div className="h-full flex flex-col bg-white overflow-hidden relative">
            {isLoading && (
                <div className="absolute inset-0 flex items-center justify-center bg-gray-50 z-10">
                    <div className="w-12 h-12 border-4 border-orange-400 border-t-transparent rounded-full animate-spin"></div>
                </div>
            )}
            {/* DOCX Preview Container - no header since modal provides one */}
            <div
                ref={containerRef}
                className="flex-1 overflow-auto p-4 docx-container"
                style={{ backgroundColor: '#f5f5f5' }}
            />

            {/* Styles for docx-preview */}
            <style>{`
                .docx-container .docx-wrapper {
                    background: white;
                    padding: 30px;
                    margin: 0 auto;
                    box-shadow: 0 2px 10px rgba(0,0,0,0.1);
                    max-width: 900px;
                }
                .docx-container section.docx {
                    margin-bottom: 20px;
                }
            `}</style>
        </div>
    );
};

export default DocViewer;
