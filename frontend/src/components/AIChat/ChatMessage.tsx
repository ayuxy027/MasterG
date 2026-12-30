import React from "react";
import { INDIAN_LANGUAGES } from "../../constants/appConstants";
import type { MessageUI } from "../../types/chat";
import MarkdownRenderer from "../ui/MarkdownRenderer";
import Accordion from "../ui/Accordion";
import StreamingMessage from "../ui/StreamingMessage";

interface ChatMessageProps {
  message: MessageUI;
  selectedLanguage: string;
  onTranslate: (messageId: string, content: string) => void;
}

const formatTimestamp = (date: Date): string => {
  return date.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });
};

const ChatMessage: React.FC<ChatMessageProps> = ({
  message,
  selectedLanguage,
  onTranslate,
}) => (
  <div>
    {message.role === "assistant" && message.isStreaming ? (
      <StreamingMessage
        content={message.content}
        isStreaming={message.isStreaming}
        sources={message.sources || []}
        timestamp={message.timestamp}
      />
    ) : (
      <div
        className={`flex ${
          message.role === "user"
            ? "justify-end"
            : "justify-start"
        }`}
      >
        <div
          className={`max-w-[85%] rounded-2xl p-4 shadow-md ${
            message.role === "user"
              ? "bg-gradient-to-br from-orange-400 to-orange-500 text-white rounded-br-sm"
              : "bg-white text-gray-800 rounded-bl-sm border-2 border-orange-100"
          }`}
        >
          {/* Message Content */}
          <div className="max-w-none">
            {message.role === "assistant" ? (
              <MarkdownRenderer content={message.content} />
            ) : (
              <p className="text-sm leading-relaxed break-words whitespace-pre-wrap">
                {message.content}
              </p>
            )}
          </div>

          {/* Timestamp */}
          <div
            className={`text-xs mt-2 ${
              message.role === "user"
                ? "text-orange-100"
                : "text-gray-500"
            }`}
          >
            {formatTimestamp(message.timestamp)}
          </div>

          {/* Source Citations - Accordion */}
          {message.sources &&
            message.sources.length > 0 &&
            !message.isStreaming && (
              <div className="mt-3">
                <Accordion
                  title="Sources"
                  icon={
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"
                      />
                    </svg>
                  }
                  badge={message.sources.length}
                >
                  <div className="space-y-2">
                    {[...message.sources]
                      .reverse()
                      .map((source, idx) => (
                        <div
                          key={idx}
                          className="bg-orange-50 rounded-lg p-3 border border-orange-200"
                        >
                          <div className="flex items-center gap-2 mb-1.5">
                            <span className="text-xs font-semibold text-orange-700">
                              {source.pdfName}
                            </span>
                          </div>
                          <p className="text-xs text-gray-700 leading-relaxed">
                            {source.snippet}
                          </p>
                        </div>
                      ))}
                  </div>
                </Accordion>
              </div>
            )}

          {/* Thinking Process - Accordion */}
          {message.thinking &&
            !message.isStreaming &&
            message.role === "assistant" && (
              <div className="mt-3">
                <Accordion
                  title="Thinking Process"
                  icon={
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"
                      />
                    </svg>
                  }
                >
                  <div className="bg-blue-50 rounded-lg p-3 border border-blue-200">
                    <p className="text-xs text-gray-700 leading-relaxed whitespace-pre-wrap font-mono">
                      {message.thinking}
                    </p>
                  </div>
                </Accordion>
              </div>
            )}

          {/* Translation Section */}
          {message.role === "assistant" &&
            !message.isStreaming &&
            !message.id.startsWith("system-") &&
            !message.id.startsWith("error-") && (
              <div className="mt-3">
                <Accordion
                  title="Translation"
                  icon={
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129"
                      />
                    </svg>
                  }
                >
                  <div className="space-y-3 p-1">
                    {/* Translated Content */}
                    {message.translatedContent ? (
                      <div className="p-3 bg-orange-50 rounded-lg border border-orange-100">
                        {/* "auto" lays out Urdu, Sindhi and Kashmiri right to left. */}
                        <p dir="auto" className="text-sm text-gray-800 whitespace-pre-wrap leading-relaxed">
                          {message.translatedContent}
                        </p>
                      </div>
                    ) : (
                      <p className="text-xs text-gray-500 italic">
                        No translation generated yet.
                      </p>
                    )}

                    {message.translationError && (
                      <p role="alert" className="text-xs text-red-600">
                        Could not translate: {message.translationError}
                      </p>
                    )}

                    {/* Translate Action */}
                    <button
                      onClick={() =>
                        onTranslate(
                          message.id,
                          message.content
                        )
                      }
                      disabled={message.isTranslating}
                      className="w-full flex items-center justify-center gap-2 px-4 py-2 bg-white border border-orange-200 text-orange-600 rounded-lg hover:bg-orange-50 transition-colors text-xs font-semibold"
                    >
                      {message.isTranslating ? (
                        <>
                          <svg
                            className="animate-spin w-3 h-3"
                            viewBox="0 0 24 24"
                          >
                            <circle
                              className="opacity-25"
                              cx="12"
                              cy="12"
                              r="10"
                              stroke="currentColor"
                              strokeWidth="4"
                              fill="none"
                            ></circle>
                            <path
                              className="opacity-75"
                              fill="currentColor"
                              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                            ></path>
                          </svg>
                          Translating to{" "}
                          {INDIAN_LANGUAGES.find(
                            (l) => l.code === selectedLanguage
                          )?.name || selectedLanguage}
                          ...
                        </>
                      ) : (
                        <>
                          <svg
                            className="w-3.5 h-3.5"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth="2"
                              d="M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129"
                            />
                          </svg>
                          {message.translatedContent
                            ? "Translate Again"
                            : "Translate"}{" "}
                          to{" "}
                          {INDIAN_LANGUAGES.find(
                            (l) => l.code === selectedLanguage
                          )?.name || selectedLanguage}
                        </>
                      )}
                    </button>
                  </div>
                </Accordion>
              </div>
            )}
        </div>
      </div>
    )}
  </div>
);

// Memoised: a streaming reply must not re-parse the Markdown of every message.
export default React.memo(ChatMessage);
