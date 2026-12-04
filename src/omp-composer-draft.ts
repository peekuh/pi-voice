import { voiceCursorPaint, type VoiceCursorFrame } from "./cursor-style.ts";

export interface ComposerDraftUI {
  getEditorText(): string;
  pasteToEditor(text: string): void;
  setWidget(key: string, content: readonly string[] | undefined): void;
}

export interface ComposerDraft {
  begin(): void;
  preview(text: string): void;
  finish(text: string): void;
  activity(frame: VoiceCursorFrame | undefined): void;
  cancel(): void;
  dispose(): void;
}

const widgetKey = "pi-voice.capture";

function transcriptText(text: string): string {
  return text.replace(/[\s\u0085]+/gu, " ").replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").trim();
}

/**
 * 19.4's public shape rows do not expose native caret coordinates (and terminal
 * caret mode has no styled caret). Keep hypotheses entirely outside the draft:
 * a transient widget paints the preview, and only finalized text is pasted.
 */
export function createComposerDraft(ui: ComposerDraftUI): ComposerDraft {
  let active = false;
  let disposed = false;
  let pending = "";
  let frame: VoiceCursorFrame | undefined;
  let rendered: string | undefined;

  function remove(): void {
    if (rendered === undefined) return;
    ui.setWidget(widgetKey, undefined);
    rendered = undefined;
  }

  function render(): void {
    if (!active || disposed) return;
    const caret = frame ? voiceCursorPaint(frame) : "▏";
    const content = pending ? `${pending} ${caret}` : caret;
    if (content === rendered) return;
    ui.setWidget(widgetKey, [content]);
    rendered = content;
  }

  function cancel(): void {
    active = false;
    pending = "";
    frame = undefined;
    remove();
  }

  return {
    begin() {
      if (disposed) return;
      active = true;
      pending = "";
      frame = undefined;
      render();
    },
    preview(text) {
      if (!active || disposed) return;
      pending = transcriptText(text);
      render();
    },
    finish(text) {
      if (!active || disposed) return;
      pending = "";
      remove();
      const committed = transcriptText(text);
      if (!committed) return;
      // No public cursor getter exists. Padding the inserted span separates it
      // from either neighbor without inspecting or replacing the user's draft.
      ui.pasteToEditor(ui.getEditorText() ? ` ${committed} ` : committed);
    },
    activity(next) {
      if (!next) {
        cancel();
        return;
      }
      if (!active || disposed) return;
      frame = next;
      render();
    },
    cancel,
    dispose() {
      cancel();
      disposed = true;
    },
  };
}
