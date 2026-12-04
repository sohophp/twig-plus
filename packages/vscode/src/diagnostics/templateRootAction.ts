import * as vscode from "vscode";
import { getConfiguredTemplateRoots } from "../language/templateConfig";

const excludedDirectories = "**/{.git,node_modules,vendor,dist,build,coverage,cache,.cache,var}/**";
const maxMatches = 100;
export const findTemplateRootCommand = "twigPlus.findTemplateRoot";

export function isRootRelativeTemplate(reference: string): boolean {
  return reference.endsWith(".twig") && !reference.startsWith("@") && !/[\\:\x00-\x1f]/.test(reference)
    && reference.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..");
}

interface RootChoice extends vscode.QuickPickItem {
  directory?: vscode.Uri;
}

let pendingUpdate: Promise<void> = Promise.resolve();

export async function findTemplateRoot(resource: vscode.Uri, reference: string): Promise<void> {
  const folder = vscode.workspace.getWorkspaceFolder(resource);
  if (!folder || !isRootRelativeTemplate(reference)) return;

  // A single-character wildcard avoids interpreting literal glob syntax in template names.
  // Verify the entire literal suffix before presenting a result.
  const pattern = "**/" + reference.replace(/[?*{}[\]]/g, "?");
  const files = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern), excludedDirectories, maxMatches + 1);
  const choices: RootChoice[] = [];
  for (const file of files.slice(0, maxMatches)) {
    if (vscode.workspace.getWorkspaceFolder(file)?.uri.toString() !== folder.uri.toString()) continue;
    const relative = vscode.workspace.asRelativePath(file, false).replaceAll("\\", "/");
    if (relative !== reference && !relative.endsWith("/" + reference)) continue;
    const root = relative.slice(0, relative.length - reference.length).replace(/\/$/, "") || ".";
    if (root.includes("*")) continue; // Such a directory cannot be expressed as a literal roots setting.
    choices.push({
      label: vscode.l10n.t("Add template root: {0}", root),
      detail: relative,
      directory: vscode.Uri.joinPath(folder.uri, root)
    });
  }
  choices.sort((a, b) => a.detail!.localeCompare(b.detail!));
  choices.push({ label: vscode.l10n.t("Choose a template directory manually…") });
  const title = vscode.l10n.t("Find template: {0}", reference);
  let placeHolder = vscode.l10n.t("Select a file to add its template root to {0}", folder.name);
  if (files.length > maxMatches) {
    placeHolder = vscode.l10n.t("Search limited to {0} results in {1}. Select a match or choose a directory.", maxMatches, folder.name);
  } else if (choices.length === 1) {
    placeHolder = vscode.l10n.t("No matching file in {0}. Choose the directory that should contain this template.", folder.uri.fsPath);
  }
  const selected = await vscode.window.showQuickPick(choices, { title, placeHolder });
  if (!selected) return;
  let directory = selected.directory;
  if (!directory) {
    const result = await vscode.window.showOpenDialog({
      title, openLabel: vscode.l10n.t("Add template root"), defaultUri: folder.uri,
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false
    });
    directory = result?.[0];
  }
  if (!directory) return;
  const file = vscode.Uri.joinPath(directory, reference);
  const root = directory.toString() === folder.uri.toString() ? "." : vscode.workspace.asRelativePath(directory, false).replaceAll("\\", "/");
  if (vscode.workspace.getWorkspaceFolder(directory)?.uri.toString() !== folder.uri.toString()
      || vscode.workspace.getWorkspaceFolder(file)?.uri.toString() !== folder.uri.toString() || root.includes("*")) {
    await vscode.window.showWarningMessage(vscode.l10n.t("Select a literal directory inside {0}.", folder.name));
    return;
  }
  try {
    if (!((await vscode.workspace.fs.stat(file)).type & vscode.FileType.File)) throw new Error();
  } catch {
    await vscode.window.showWarningMessage(vscode.l10n.t("Template file not found: {0}", file.fsPath));
    return;
  }

  // Two completed pickers can update the same folder. Read the latest roots inside the queue.
  const update = pendingUpdate.then(async () => {
    const roots = getConfiguredTemplateRoots(resource);
    if (roots.some(existing => existing.replace(/\\/g, "/").replace(/\/$/, "") === root)) return;
    await vscode.workspace.getConfiguration("twigPlus", resource).update(
      "templates.roots", [...roots, root], vscode.ConfigurationTarget.WorkspaceFolder
    );
  });
  pendingUpdate = update.catch(() => {});
  await update;
}
