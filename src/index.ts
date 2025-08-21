import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
// Import directly from lib to avoid index.js debug self-test running under ESM
import pdfParseLib from "pdf-parse/lib/pdf-parse.js";
import { createWorker } from "tesseract.js";
import { spawn } from "node:child_process";

// Simple helper to detect if a buffer is a PDF by checking the header
function isPdf(buffer: Buffer): boolean {
  if (buffer.length < 5) return false;
  const header = buffer.subarray(0, 5).toString("ascii");
  return header === "%PDF-";
}

async function extractTextFromPdfBuffer(buffer: Buffer): Promise<string> {
  const data = await (pdfParseLib as any)(buffer);
  return data.text || "";
}

async function ocrWithCli(buffer: Buffer): Promise<string> {
  // Write buffer to a temp PNG and run `tesseract` CLI for robust offline OCR
  const os = await import("node:os");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ocr-"));
  const imgPath = path.join(tmpDir, `page.png`);

  try {
    await fs.writeFile(imgPath, buffer);

    return await new Promise<string>((resolve, reject) => {
      const proc = spawn("tesseract", [imgPath, "stdout", "-l", "eng"]);
      let out = "";
      let err = "";
      proc.stdout.on("data", (d) => (out += d.toString()));
      proc.stderr.on("data", (d) => (err += d.toString()));
      proc.on("error", (error) =>
        reject(new Error(`tesseract command failed: ${error.message}`))
      );
      proc.on("close", (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`tesseract failed with code ${code}: ${err}`));
      });
    });
  } finally {
    // Clean up temp file
    try {
      await fs.unlink(imgPath);
      await fs.rmdir(tmpDir);
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function ocrImageBuffer(buffer: Buffer): Promise<string> {
  // Prefer native tesseract CLI when available; fallback to tesseract.js
  try {
    return await ocrWithCli(buffer);
  } catch {
    const worker = await createWorker("eng");
    try {
      const { data } = await worker.recognize(buffer);
      return data.text || "";
    } finally {
      await worker.terminate();
    }
  }
}

async function runPdfToPpmToPngArray(pdfBuffer: Buffer): Promise<Buffer[]> {
  // Use pdf-to-ppm -png -r 300 -single-file? No, we want multi page: outputs name-1.png, name-2.png. We'll capture to temp dir.
  const os = await import("node:os");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pdf-ppm-"));
  const base = path.join(tmpDir, "page");

  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn("pdftoppm", ["-png", "-r", "200", "-", base]);
      let stderr = "";
      proc.stderr.on("data", (d) => (stderr += d.toString()));
      proc.on("error", (error) =>
        reject(new Error(`pdftoppm command failed: ${error.message}`))
      );
      proc.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`pdftoppm failed with code ${code}: ${stderr}`));
      });
      proc.stdin.write(pdfBuffer);
      proc.stdin.end();
    });

    // Read generated PNGs (page-1.png, page-2.png, ...)
    const files = await fs.readdir(tmpDir);
    const PNGs = files
      .filter((f) => f.startsWith("page-") && f.endsWith(".png"))
      .sort((a, b) => {
        const na = parseInt(a.split("-")[1]);
        const nb = parseInt(b.split("-")[1]);
        return na - nb;
      });
    const buffers: Buffer[] = [];
    for (const f of PNGs) {
      buffers.push(await fs.readFile(path.join(tmpDir, f)));
    }
    return buffers;
  } finally {
    // Clean up temp directory
    try {
      const files = await fs.readdir(tmpDir);
      for (const file of files) {
        await fs.unlink(path.join(tmpDir, file));
      }
      await fs.rmdir(tmpDir);
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function ocrPdfByImages(buffer: Buffer): Promise<string> {
  // Try native text extraction via pdf-parse first (caller does this), fallback here to OCR by rasterizing pages
  // Prefer pdftoppm (Poppler) for performance; if unavailable, fallback to whole-file OCR
  try {
    const pagePngBuffers = await runPdfToPpmToPngArray(buffer);
    if (pagePngBuffers.length === 0) {
      throw new Error("No pages extracted from PDF");
    }
    let text = "";
    for (const pageBuf of pagePngBuffers) {
      try {
        const t = await ocrImageBuffer(pageBuf);
        text += t.trim() + "\n\n";
      } catch (error) {
        console.error("OCR failed for a page:", error);
        // Continue with other pages
      }
    }
    return text.trim();
  } catch (error) {
    console.error("pdftoppm failed, cannot OCR PDF by images:", error);
    throw new Error(
      "PDF OCR failed: pdftoppm is required for PDF OCR but is not available or failed"
    );
  }
}

const extractArgsShape = {
  path: z.string().optional().describe("Path to a local PDF or image file"),
  base64: z
    .string()
    .optional()
    .describe(
      "Base64-encoded PDF or image content. Mutually exclusive with path."
    ),
  ocr: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Force OCR. If false, try native PDF text extraction first and fall back to OCR if needed."
    ),
};
const extractArgs = z.object(extractArgsShape);

type ExtractArgs = z.infer<typeof extractArgs>;

async function getBufferFromInput(
  args: ExtractArgs
): Promise<{ buffer: Buffer; filename?: string }> {
  if (!!args.path === !!args.base64) {
    throw new Error("Provide exactly one of 'path' or 'base64'");
  }
  if (args.path) {
    const resolved = path.resolve(args.path);
    const buffer = await fs.readFile(resolved);
    return { buffer, filename: path.basename(resolved) };
  }
  // base64
  const b64 = args.base64!.replace(/^data:.*;base64,/, "");
  const buffer = Buffer.from(b64, "base64");
  return { buffer };
}

async function extractPipeline(args: ExtractArgs): Promise<string> {
  try {
    const { buffer } = await getBufferFromInput(args);

    if (args.ocr) {
      if (isPdf(buffer)) {
        return await ocrPdfByImages(buffer);
      }
      return await ocrImageBuffer(buffer);
    }

    if (isPdf(buffer)) {
      try {
        const text = await extractTextFromPdfBuffer(buffer);
        if (text && text.trim().length > 0) return text.trim();
      } catch (error) {
        console.error("PDF text extraction failed:", error);
      }
      // No embedded text found or extraction failed, try OCR fallback
      return await ocrPdfByImages(buffer);
    }

    // Not a PDF; try OCR as image
    return await ocrImageBuffer(buffer);
  } catch (error) {
    throw new Error(
      `Text extraction failed: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

async function main() {
  const server = new McpServer({
    name: "pdf-reader-mcp",
    version: "0.1.0",
  });

  server.registerTool(
    "extract_text_from_pdf",
    {
      title: "Extract Text from PDF or Image",
      description:
        "Extract text from a PDF or image. Provide either a local path or base64 content. Optionally force OCR.",
      inputSchema: extractArgsShape,
    },
    async ({ path, base64, ocr }: ExtractArgs) => {
      const text = await extractPipeline({ path, base64, ocr });
      return {
        content: [
          {
            type: "text",
            text,
          },
        ],
      };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
