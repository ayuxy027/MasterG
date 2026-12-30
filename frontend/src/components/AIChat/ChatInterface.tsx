import React, { useState, useRef, useEffect, useCallback } from "react";
import {
  sendStreamingQuery,
  uploadFile,
  ChatApiError,
  getSessionDocuments,
  translateMessage,
} from "../../services/chatApi";
import type {
  MessageUI,
  UploadProgress,
  FileListItem,
  MentionedFile,
  StreamChunk,
} from "../../types/chat";
import ChatMessage from "./ChatMessage";
import { applyStreamChunks } from "./applyStreamChunks";
import { createFrameBatcher } from "../../utils/frameBatcher";
import { MessageSkeleton } from "../ui/Skeleton";
import MicButton from "../ui/MicButton";
import MentionInput from "../ui/MentionInput";
import { Check, X } from "lucide-react";

interface ChatInterfaceProps {
  userId: string;
  sessionId: string;
  messages: MessageUI[];
  setMessages: React.Dispatch<React.SetStateAction<MessageUI[]>>;
  onSessionUpdate: (sessionId: string, firstUserMessage?: string) => void;
  initialPrompt?: string | null;
  onInitialPromptConsumed?: () => void;
  selectedLanguage: string;
  selectedGrade: string;
  /** Owned by the page, so a tab switch does not cancel the reply. */
  streamAbortRef: React.MutableRefObject<AbortController | null>;
}

const ChatInterface: React.FC<ChatInterfaceProps> = ({
  userId,
  sessionId,
  messages,
  setMessages,
  onSessionUpdate,
  initialPrompt,
  onInitialPromptConsumed,
  selectedLanguage,
  selectedGrade,
  streamAbortRef,
}) => {
  const [inputValue, setInputValue] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress[]>([]);
  const [uploadedFiles, setUploadedFiles] = useState<FileListItem[]>([]);
  const [selectedMentions, setSelectedMentions] = useState<MentionedFile[]>([]);
  const [isFirstMessage, setIsFirstMessage] = useState(true);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [messages]);

  const loadUploadedFiles = useCallback(async () => {
    try {
      const files = await getSessionDocuments(userId, sessionId);
      setUploadedFiles(files);
    } catch (error) {
      console.error("Failed to load files:", error);
    }
  }, [userId, sessionId]);

  useEffect(() => {
    loadUploadedFiles();
  }, [loadUploadedFiles]);

  useEffect(() => {
    setIsFirstMessage(messages.length === 0);
  }, [sessionId, messages.length]);

  // Handle initial prompt from Plan mode
  useEffect(() => {
    if (initialPrompt) {
      setInputValue(initialPrompt);
      onInitialPromptConsumed?.();
    }
  }, [initialPrompt, onInitialPromptConsumed]);

  // A reply can still be streaming after this component was remounted.
  const isBusy = isLoading || messages.some((m) => m.isStreaming);

  const handleSendMessage = async () => {
    if (inputValue.trim() === "" || isBusy) return;

    // Get mentioned file IDs for filtering
    const mentionedFileIds = selectedMentions.map((m) => m.fileId);
    const messageContent = inputValue.trim();
    const shouldGenerateName = isFirstMessage && messages.length === 0;

    const userMessage: MessageUI = {
      id: `user-${Date.now()}`,
      role: "user",
      content: messageContent,
      timestamp: new Date(),
    };

    setMessages((prev) => [...prev, userMessage]);
    setInputValue("");
    setSelectedMentions([]); // Clear mentions after sending
    setIsLoading(true);
    setIsFirstMessage(false);

    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;

    try {
      const assistantMessageId = `assistant-${Date.now()}`;

      const streamingMessage: MessageUI = {
        id: assistantMessageId,
        role: "assistant",
        content: "",
        timestamp: new Date(),
        isStreaming: true,
        streamingLayer: "analyzing",
        sources: [],
      };
      setMessages((prev) => [...prev, streamingMessage]);

      const frames = createFrameBatcher<StreamChunk>((chunks) => {
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantMessageId ? applyStreamChunks(msg, chunks) : msg
          )
        );
      });

      try {
        await sendStreamingQuery(
          userId,
          sessionId,
          userMessage.content,
          frames.push,
          mentionedFileIds.length > 0 ? mentionedFileIds : undefined,
          controller.signal,
          selectedGrade
        );
      } finally {
        frames.flush();
      }

      onSessionUpdate(sessionId, shouldGenerateName ? messageContent : undefined);
    } catch (error) {
      if (controller.signal.aborted) return;
      console.error("Failed to send message:", error);

      const failureText =
        error instanceof ChatApiError
          ? `Error: ${error.message}`
          : "Failed to get response. Please try again.";

      setMessages((prev) =>
        prev.map((msg) =>
          msg.isStreaming
            ? {
                ...msg,
                isStreaming: false,
                // Half an answer must not pass for a whole one.
                content: msg.content ? `${msg.content}\n\n*${failureText}*` : failureText,
              }
            : msg
        )
      );
    } finally {
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
      }
      setIsLoading(false);
    }
  };

  const handleTranslateMessage = useCallback(async (messageId: string, content: string) => {
    const targetLanguage = selectedLanguage;

    setMessages((prev) =>
      prev.map((msg) =>
        msg.id === messageId ? { ...msg, isTranslating: true, translationError: undefined } : msg
      )
    );

    try {
      const response = await translateMessage(userId, sessionId, content, "en", targetLanguage);

      if (!response.success || !response.translated) {
        throw new Error(response.error || "Translation failed");
      }

      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === messageId
            ? {
                ...msg,
                translatedContent: response.translated,
                translatedLanguage: targetLanguage,
                isTranslating: false,
              }
            : msg
        )
      );
    } catch (error) {
      console.error("Translation error:", error);
      const translationError = error instanceof Error ? error.message : "Translation failed";
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === messageId ? { ...msg, isTranslating: false, translationError } : msg
        )
      );
    }
  }, [userId, sessionId, selectedLanguage, setMessages]);

  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;

    const fileArray = Array.from(files);
    if (fileInputRef.current) fileInputRef.current.value = "";

    for (const file of fileArray) {
      const fileId = `upload-${Date.now()}-${Math.random()
        .toString(36)
        .substring(2, 11)}`;

      // Add to upload progress tracking
      setUploadProgress((prev) => [
        ...prev,
        { fileId, fileName: file.name, progress: 0, status: "uploading" },
      ]);

      try {
        await uploadFile(userId, sessionId, file, (progress) => {
          setUploadProgress((prev) =>
            prev.map((item) =>
              item.fileId === fileId
                ? {
                    ...item,
                    progress,
                    status: progress < 100 ? "uploading" : "processing",
                  }
                : item
            )
          );
        });

        // Success
        setUploadProgress((prev) =>
          prev.map((item) =>
            item.fileId === fileId
              ? { ...item, status: "completed", progress: 100 }
              : item
          )
        );

        // Add system message
        const systemMessage: MessageUI = {
          id: `system-${Date.now()}`,
          role: "assistant",
          content: `Successfully uploaded **${file.name}**. You can now ask questions about this document!`,
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, systemMessage]);

        // Refresh uploaded files list for dynamic prompts
        loadUploadedFiles();

        // Remove from progress after 3 seconds
        setTimeout(() => {
          setUploadProgress((prev) =>
            prev.filter((item) => item.fileId !== fileId)
          );
        }, 3000);
      } catch (error) {
        console.error("Upload failed:", error);

        setUploadProgress((prev) =>
          prev.map((item) =>
            item.fileId === fileId
              ? {
                  ...item,
                  status: "error",
                  error:
                    error instanceof ChatApiError
                      ? error.message
                      : "Upload failed",
                }
              : item
          )
        );

        // Add error message
        const errorMessage: MessageUI = {
          id: `error-${Date.now()}`,
          role: "assistant",
          content: `Failed to upload **${file.name}**: ${
            error instanceof ChatApiError ? error.message : "Unknown error"
          }`,
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, errorMessage]);
      }
    }

    // Clear file input
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleKeyPress = (e: React.KeyboardEvent) => {
    // While an input method is composing a word, Enter only finishes the word.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  const getExamplePrompts = () => {
    // Only show example prompts when documents are uploaded
    if (uploadedFiles.length > 0) {
      return [
        "Summarize the key points from the documents",
        "Explain the main concepts in simple terms",
        "What are the important topics covered?",
      ];
    }

    // Return empty array if no files (prompts won't be shown anyway)
    return [];
  };

  return (
    <div className="h-full flex flex-col bg-white/50 overflow-hidden">
      {/* Messages Container */}
      <div ref={messagesContainerRef} className="flex-1 overflow-y-auto p-4 sm:p-6 bg-gradient-to-b from-white to-orange-50/30 min-h-0">
        {messages.length === 0 ? (
          <div className="flex items-center justify-center h-full">
            <div className="text-center px-4">
              <div className="w-20 h-20 mx-auto mb-4 rounded-full bg-gradient-to-br from-orange-100 to-orange-200 flex items-center justify-center">
                <svg
                  className="w-10 h-10 text-orange-400"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                  />
                </svg>
              </div>
              <p className="text-lg text-gray-600 font-medium mb-2">
                Start a conversation
              </p>
              <p className="text-sm text-gray-500 mb-4">
                Upload documents and ask questions about them
              </p>
              <button
                onClick={() => fileInputRef.current?.click()}
                className="px-6 py-2 bg-orange-400 text-white rounded-lg hover:bg-orange-500 transition-colors font-medium"
              >
                Upload Document
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="space-y-4">
              {messages.map((message) => (
                <ChatMessage
                  key={message.id}
                  message={message}
                  selectedLanguage={selectedLanguage}
                  onTranslate={handleTranslateMessage}
                />
              ))}

              {isLoading && !messages.some((m) => m.isStreaming) && (
                <MessageSkeleton />
              )}
            </div>
            <div ref={messagesEndRef} />
          </>
        )}
      </div>

      {/* Upload Progress Indicators */}
      {uploadProgress.length > 0 && (
        <div className="px-4 py-2 bg-orange-50 border-t border-orange-200 space-y-2">
          {uploadProgress.map((upload) => (
            <div key={upload.fileId} className="flex items-center gap-3">
              <svg
                className="w-4 h-4 text-orange-600 flex-shrink-0"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                />
              </svg>
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="text-gray-700 truncate">
                    {upload.fileName}
                  </span>
                  <span className="text-gray-500 ml-2 flex items-center">
                    {upload.status === "completed" ? (
                      <Check className="w-3 h-3" />
                    ) : upload.status === "error" ? (
                      <X className="w-3 h-3" />
                    ) : (
                      `${Math.round(upload.progress)}%`
                    )}
                  </span>
                </div>
                <div className="w-full bg-gray-200 rounded-full h-1.5">
                  <div
                    className={`h-1.5 rounded-full transition-all ${
                      upload.status === "completed"
                        ? "bg-green-500"
                        : upload.status === "error"
                        ? "bg-red-500"
                        : "bg-orange-500"
                    }`}
                    style={{ width: `${upload.progress}%` }}
                  />
                </div>
                {upload.error && (
                  <p className="text-xs text-red-600 mt-1">{upload.error}</p>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Compact Input Area - All controls on one line */}
      <div className="flex-shrink-0 border-t-2 border-orange-200 p-3 bg-white">
        {/* Hidden file input */}
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={(e) => handleFileUpload(e.target.files)}
          accept=".pdf,.txt,.doc,.docx,.ppt,.pptx,.jpg,.jpeg,.png,.gif,.webp,image/*"
          multiple
        />

        {/* Single Line Input with all controls - centered vertically */}
        <div className="flex gap-2 items-center">
          {/* Upload Button */}
          <button
            onClick={() => fileInputRef.current?.click()}
            className="p-2.5 text-orange-600 hover:text-orange-700 bg-orange-50 hover:bg-orange-100 rounded-xl transition-all border-2 border-orange-200 hover:border-orange-300 flex-shrink-0"
            title="Upload files (PDF, TXT, DOC, PPT, Images)"
          >
            <svg
              className="w-5 h-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
              />
            </svg>
          </button>

          {/* Text Input - Takes remaining space */}
          <MentionInput
            value={inputValue}
            onChange={setInputValue}
            selectedMentions={selectedMentions}
            onMentionsChange={setSelectedMentions}
            availableFiles={uploadedFiles}
            placeholder="Ask anything about your documents..."
            disabled={isBusy}
            onKeyPress={handleKeyPress}
          />

          {/* Voice Input Button */}
          <MicButton
            onTranscript={(text) => {
              setInputValue((prev) => (prev ? `${prev} ${text}` : text));
            }}
            disabled={isBusy}
          />

          {/* Send Button */}
          <button
            onClick={handleSendMessage}
            disabled={!inputValue.trim() || isBusy}
            className={`p-2.5 rounded-xl transition-all flex-shrink-0 border-2 ${
              inputValue.trim() && !isBusy
                ? "bg-gradient-to-br from-orange-400 to-orange-500 text-white border-orange-400 hover:from-orange-500 hover:to-orange-600 shadow-md hover:shadow-lg"
                : "bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed"
            }`}
          >
            <svg
              className="w-5 h-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"
              />
            </svg>
          </button>
        </div>

        {/* Example Prompts - Compact - Only show if documents uploaded */}
        {uploadedFiles.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 mt-2">
            <span className="text-xs text-gray-500 font-medium">Try:</span>
            {getExamplePrompts().map((prompt) => (
              <button
                key={prompt}
                className="text-xs bg-orange-50 text-orange-700 px-2.5 py-1 rounded-full hover:bg-orange-100 hover:text-orange-800 transition-all border border-orange-200 font-medium"
                onClick={() => setInputValue(prompt)}
                disabled={isBusy}
              >
                {prompt}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default ChatInterface;
