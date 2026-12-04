import { beforeEach, describe, expect, it, vi } from "vitest";
import { URI, Utils } from "vscode-uri";
import { findTemplateRoot } from "../src/diagnostics/templateRootAction";

const editor = vi.hoisted(() => ({
  findFiles: vi.fn(), stat: vi.fn(), update: vi.fn(), pick: vi.fn(),
  open: vi.fn(), warn: vi.fn(), get: vi.fn()
}));
const folder = { name: "site", uri: URI.file("/site") };
const page = URI.file("/site/page.twig");
const target = "parts/header.twig";
vi.mock("vscode", () => ({
  Uri: { joinPath: (uri: URI, ...parts: string[]) => Utils.joinPath(uri, ...parts) },
  RelativePattern: class { constructor(public base: unknown, public pattern: string) {} },
  FileType: { File: 1 }, ConfigurationTarget: { WorkspaceFolder: 3 },
  workspace: {
    getWorkspaceFolder: (uri: URI) => uri.path === "/site" || uri.path.startsWith("/site/") ? folder : undefined,
    asRelativePath: (uri: URI) => uri.path.slice("/site/".length),
    findFiles: editor.findFiles, fs: { stat: editor.stat },
    getConfiguration: () => ({ get: editor.get, update: editor.update })
  },
  window: { showQuickPick: editor.pick, showOpenDialog: editor.open, showWarningMessage: editor.warn },
  l10n: { t: (text: string, ...args: unknown[]) => text.replace(/\{(\d+)\}/g, (_, index) => String(args[index])) }
}));

describe("missing template root quick fix", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    editor.get.mockReturnValue(["templates"]);
    editor.findFiles.mockResolvedValue([]);
    editor.stat.mockResolvedValue({ type: 1 });
  });

  it("infers the full reference suffix and keeps the existing roots", async () => {
    editor.findFiles.mockResolvedValue([URI.file("/site/theme/views/parts/header.twig")]);
    editor.pick.mockImplementation(async items => items[0]);
    await findTemplateRoot(page, target);
    expect(editor.findFiles.mock.calls[0][0].pattern).toBe("**/parts/header.twig");
    expect(editor.pick.mock.calls[0][0][0].detail).toBe("theme/views/parts/header.twig");
    expect(editor.update).toHaveBeenCalledWith("templates.roots", ["templates", "theme/views"], 3);
  });

  it("lists matching files, writes only the selected root, and ignores incidental basename matches", async () => {
    editor.findFiles.mockResolvedValue(["a/parts/header.twig", "b/parts/header.twig", "c/header.twig"].map(p => Utils.joinPath(folder.uri, p)));
    editor.pick.mockImplementation(async items => items[1]);
    await findTemplateRoot(page, target);
    expect(editor.pick.mock.calls[0][0].map((item: {detail?: string}) => item.detail)).toEqual(["a/parts/header.twig", "b/parts/header.twig", undefined]);
    expect(editor.update).toHaveBeenCalledWith("templates.roots", ["templates", "b"], 3);
  });

  it("accepts a manually selected workspace root only if it contains the referenced file", async () => {
    editor.pick.mockImplementation(async items => items.at(-1));
    editor.open.mockResolvedValue([folder.uri]);
    await findTemplateRoot(page, target);
    expect(editor.update).toHaveBeenCalledWith("templates.roots", ["templates", "."], 3);
    editor.update.mockClear();
    editor.stat.mockRejectedValue(new Error("missing"));
    await findTemplateRoot(page, target);
    expect(editor.warn).toHaveBeenCalled();
    expect(editor.update).not.toHaveBeenCalled();
  });

  it("leaves settings alone on cancellation, outside directories, or duplicate roots", async () => {
    await findTemplateRoot(page, target);
    editor.pick.mockImplementation(async items => items.at(-1));
    await findTemplateRoot(page, target);
    editor.open.mockResolvedValue([URI.file("/another-project/views")]);
    await findTemplateRoot(page, target);
    editor.open.mockResolvedValue([URI.file("/site/templates")]);
    await findTemplateRoot(page, target);
    expect(editor.update).not.toHaveBeenCalled();
  });

  it("limits inference to ordinary loader paths", async () => {
    for (const name of ["../parts/header.twig", "./sibling.twig", "@site/header.twig", "/header.twig", "Bundle::header.twig"]) {
      await findTemplateRoot(page, name);
    }
    expect(editor.findFiles).not.toHaveBeenCalled();
    expect(editor.update).not.toHaveBeenCalled();
  });
});
