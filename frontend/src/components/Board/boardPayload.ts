import type { boardSessionApi } from '../../services/boardApi';

export type BoardPayload = Parameters<typeof boardSessionApi.saveSession>[2];
type Note = NonNullable<BoardPayload['stickyNotes']>[number];

/**
 * The saved form of a board. Autosave compares these to skip unchanged boards,
 * so loading and saving must build them the same way.
 */
export function buildBoardPayload(board: Required<Omit<BoardPayload, 'sessionName'>>): BoardPayload {
  return {
    drawingPaths: board.drawingPaths.map(({ points, color, strokeWidth, tool }) => ({
      points, color, strokeWidth, tool,
    })),
    cards: board.cards.map(({ id, title, content, x, y, width, height }) => ({
      id, title, content, x, y, width, height,
    })),
    stickyNotes: board.stickyNotes.map((note): Note => ({
      id: note.id,
      x: note.x,
      y: note.y,
      text: note.text,
      color: note.color,
      width: note.width,
      height: note.height,
      enableMarkdown: note.enableMarkdown,
      ruled: note.ruled,
      fontSize: note.fontSize,
      fontFamily: note.fontFamily,
      isBold: note.isBold,
      isItalic: note.isItalic,
      isUnderline: note.isUnderline,
    })),
    viewOffset: board.viewOffset,
    zoom: board.zoom,
  };
}
