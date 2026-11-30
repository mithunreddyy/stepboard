/**
 * File readers: the built-in PDF text reader, CSV and JSON parsing, and type detection.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractPdfText } from "../src/files/pdf.ts";
import { detectType, parseCsv, readFile } from "../src/files/parse.ts";
import { makePdf } from "./pdf-fixtures.ts";

const enc = (s: string) => new TextEncoder().encode(s);

test("pdf: plain and compressed text, lines and pages", () => {
  for (const compress of [false, true]) {
    const pdf = makePdf({ pages: [["Jane Doe", "Skills: TypeScript, SQL"], ["Experience"]], compress });
    assert.equal(extractPdfText(pdf), "Jane Doe\nSkills: TypeScript, SQL\n\nExperience");
  }
});

test("pdf: ToUnicode map and object streams", () => {
  assert.equal(extractPdfText(makePdf({ pages: [["José in Zürich", "नमस्ते"]], toUnicode: true, objectStreams: true, compress: true })), "José in Zürich\nनमस्ते");
});

test("pdf: per-glyph positioning reads as words", () => {
  assert.equal(extractPdfText(makePdf({ pages: [["Senior Data Engineer"]], perGlyph: true })), "Senior Data Engineer");
});

test("pdf: per-glyph text at real advances, with and without a Widths array", () => {
  for (const widths of [true, false]) {
    assert.equal(extractPdfText(makePdf({ pages: [["Summary Swimming Team", "Will fill a little mill"]], perGlyph: true, widths })), "Summary Swimming Team\nWill fill a little mill", `widths: ${widths}`);
  }
});

test("pdf: MacRoman encoding and size set by the text matrix (macOS Quartz output)", () => {
  assert.equal(extractPdfText(makePdf({ pages: [["Data Engineer, Zürich", "Next line"]], macRoman: true, perGlyph: true, matrixSize: true })), "Data Engineer, Zürich\nNext line");
});

test("pdf: clear errors", () => {
  assert.throws(() => extractPdfText(makePdf({ pages: [["x"]], encrypted: true })), /This PDF is password-protected/);
  assert.throws(() => extractPdfText(makePdf({ pages: [[]], imageOnly: true })), /No text found; this PDF may be a scanned image/);
  assert.throws(() => extractPdfText(enc("hello")), /This file is not a PDF/);
});

test("csv: BOM, quotes, newlines in quotes, trailing blank line", () => {
  assert.deepEqual(parseCsv('﻿title,company\n"Engineer, Data","Acme\nLabs"\nDesigner,Beta\n\n'), [
    { title: "Engineer, Data", company: "Acme\nLabs" },
    { title: "Designer", company: "Beta" },
  ]);
  assert.throws(() => parseCsv('a,b\n"open,1\n'), /CSV line 2: a quoted value is not closed/);
});

test("json and type detection", () => {
  assert.deepEqual(readFile("json", enc('{"a":[1]}')), { text: '{"a":[1]}', data: { a: [1] } });
  assert.throws(() => readFile("json", enc("{oops")), /JSON:/);
  assert.deepEqual(readFile("csv", enc("a,b\n1,2\n")), { text: "a,b\n1,2\n", data: [{ a: "1", b: "2" }] });
  assert.deepEqual(readFile("markdown", enc("﻿# Hi")), { text: "# Hi", data: null });
  assert.equal(detectType("cv.PDF", makePdf({ pages: [["x"]] })), "pdf");
  assert.equal(detectType("notes.md", enc("# x")), "markdown");
  assert.equal(detectType("jobs.csv", enc("a")), "csv");
  assert.throws(() => detectType("cv.docx", enc("x")), /Supported files: PDF, text, Markdown, CSV and JSON/);
  assert.throws(() => detectType("cv.pdf", enc("not a pdf")), /This file is not a PDF/);
});
