import assert from "node:assert/strict";
import { test } from "node:test";
import { createComposerDraft, type ComposerDraftUI } from "../src/omp-composer-draft.ts";
import { voiceCursorPaint, type VoiceCursorFrame } from "../src/cursor-style.ts";

class Composer implements ComposerDraftUI {
  text: string;
  offset: number;
  widget: readonly string[] | undefined;
  pasted: string[] = [];

  constructor(text = "", offset = text.length) {
    this.text = text;
    this.offset = offset;
  }

  getEditorText(): string { return this.text; }

  pasteToEditor(text: string): void {
    this.pasted.push(text);
    this.text = this.text.slice(0, this.offset) + text + this.text.slice(this.offset);
    this.offset += text.length;
  }

  setWidget(_key: string, content: readonly string[] | undefined): void {
    this.widget = content;
  }
}

const recording: VoiceCursorFrame = {
  state: "recording", level: 0.8, active: true, nowMs: 0,
  reducedMotion: false, color: false,
};

test("interim revisions and audio animation never alter an arbitrary native draft or caret", () => {
  const prefix = "before\n👩🏽‍💻alpha";
  const suffix = "omega\nafter";
  const ui = new Composer(prefix + suffix, prefix.length);
  const draft = createComposerDraft(ui);
  draft.begin();
  draft.preview("hello world");
  draft.preview("hi");
  draft.activity(recording);
  assert.deepEqual(ui.widget, [`hi ${voiceCursorPaint(recording)}`]);
  assert.equal(ui.text, prefix + suffix);
  assert.equal(ui.offset, prefix.length);
  assert.deepEqual(ui.pasted, []);
  draft.cancel();
  assert.equal(ui.widget, undefined);
  assert.equal(ui.text, prefix + suffix);
  assert.equal(ui.offset, prefix.length);
});

test("finals paste only committed text at the current native caret, preserving intervening user edits", () => {
  const ui = new Composer("leftRIGHT", 4);
  const draft = createComposerDraft(ui);
  draft.begin();
  draft.preview("discarded hypothesis");
  ui.pasteToEditor(" user edit ");
  ui.offset = 0;
  draft.finish("Final text.");
  assert.equal(ui.text, " Final text. left user edit RIGHT");
  assert.equal(ui.offset, " Final text. ".length);
  assert.deepEqual(ui.pasted, [" user edit ", " Final text. "]);
  assert.equal(ui.widget, undefined);
  draft.preview("next provisional segment");
  draft.cancel();
  assert.equal(ui.text, " Final text. left user edit RIGHT");
});

test("empty finals discard hypotheses while repeated finalized segments remain distinct", () => {
  const ui = new Composer();
  const draft = createComposerDraft(ui);
  draft.begin();
  draft.preview("not committed");
  draft.finish(" \r\n\u0000");
  assert.equal(ui.widget, undefined);
  assert.equal(ui.text, "");
  draft.finish("again");
  draft.preview("revision");
  draft.finish("again");
  assert.equal(ui.text, "again again ");
  draft.cancel();
  assert.equal(ui.text, "again again ");
});

test("preview and final normalization keep terminal controls and newlines outside the submission", () => {
  const ui = new Composer();
  const draft = createComposerDraft(ui);
  draft.begin();
  const text = " \thello\r\n world\u0085next\u0000!\u001b\u007f\u009f ";
  draft.preview(text);
  assert.deepEqual(ui.widget, ["hello world next! ▏"]);
  draft.finish(text);
  assert.equal(ui.text, "hello world next!");
  assert.equal(ui.widget, undefined);
});

test("idle and disposal remove transient presentation and reject late provider callbacks", () => {
  const ui = new Composer("draft");
  const draft = createComposerDraft(ui);
  draft.begin();
  draft.preview("temporary");
  draft.activity(undefined);
  draft.preview("late");
  draft.finish("late");
  assert.equal(ui.widget, undefined);
  assert.equal(ui.text, "draft");
  draft.begin();
  draft.activity({ ...recording, state: "transcribing" });
  assert.deepEqual(ui.widget, ["▄"]);
  draft.dispose();
  draft.begin();
  draft.activity(recording);
  draft.preview("late");
  draft.finish("late");
  draft.cancel();
  assert.equal(ui.widget, undefined);
  assert.equal(ui.text, "draft");
  assert.deepEqual(ui.pasted, []);
});
