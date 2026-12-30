import type { DocumentInfo } from "../types/topic";
import { API_BASE_URL } from "../config/api";


export async function getDocuments(
    userId: string,
    sessionId: string
): Promise<DocumentInfo[]> {
    const response = await fetch(
        `${API_BASE_URL}/api/analyze/documents?userId=${encodeURIComponent(userId)}&sessionId=${encodeURIComponent(sessionId)}`,
        { method: "GET" }
    );

    if (!response.ok) {
        throw new Error("Failed to get documents");
    }

    const data = await response.json();
    return data.documents;
}
