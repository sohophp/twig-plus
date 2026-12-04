import {
  createConnection, ProposedFeatures, TextDocuments, TextDocumentSyncKind,
  CodeActionKind, CompletionItemKind, DiagnosticSeverity, DocumentSymbol, LSPErrorCodes, MarkupKind, ResponseError, SymbolKind,
  type Hover, type InitializeResult, InsertTextFormat, type Location, type Range, type SelectionRange, SemanticTokensBuilder,
  type SignatureHelp, TextEdit
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { readdir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeHybridDiagnostics, collectHybridSelectionRanges, collectTemplateCompletionCandidates, createDocumentModel, createWorkspaceModel, DEFAULT_TEMPLATE_ROOTS, getHybridTokenContextAtOffset, getTemplateReferenceMatch, getTwigCallable, getTwigDiagnosticCode, getTwigOperator, getTwigTag, parseDocument, resolveTemplateWorkspacePath, type DocumentModel, type SemanticSymbol, type TemplateNamespaces, type TemplateUriResolver } from "@twig-plus/parser";
import { formatTwigRangeWithResult, formatTwigWithResult, type FormatterOptions, type FormatterStage } from "@twig-plus/formatter";
import { EmbeddedJavaScriptService, embeddedSemanticTokenLegend } from "./embeddedJavaScript";
import { getTwigCatalogEntry, getTwigCompletions, getTwigExpressionPrefix, getTwigMemberContext, resolveProjectMembers, SYMFONY_APP_MEMBERS, TwigCompletionRegistry, type ProjectCompletionEntry, type ProjectTypeIndex } from "./twigCompletion";
import { collectSymfonyReferences, getSymfonyReferenceAtOffset, getSymfonyReferenceMatch, requiredSymfonyPackages, type SymfonyReferenceKind } from "./symfonyReference";
import { readStaticSymfonyReferences } from "./staticSymfonyIndex";
import { parseTwigExtensionGlobals } from "./staticTwigGlobals";
import { getTwigStructuralQuickFixes } from "./twigCodeActions";
import { changedContextDocuments, mergeProjectContexts, ProjectContextIndex, type LoadedControllerContext } from "./projectContexts";
import { collectSymfonyRouteRenameEdits } from "./symfonyRouteRename";

export interface TwigPlusServerOptions {
  diagnoseUnresolvedNames?: boolean;
  globals?: string[];
  formatter?: Partial<FormatterOptions>;
  resolveTemplate?: TemplateUriResolver;
}
interface TwigPlusSettings {
  format?: Partial<FormatterOptions> & { enable?: boolean };
  templates?: { roots?: string[] };
  diagnostics?: { unresolvedNames?: boolean; unresolvedNameMode?: "safe" | "strict" | "off"; globals?: string[] };
  twig?: { version?: string };
  symfony?: { reference?: "auto" | "on" | "off" };
}

interface LoadedSymfonyReference { name: string; detail?: string; documentation?: string; source?: { uri: string; line: number; character: number }; }
interface LoadedProjectMetadata {
  completions: ProjectCompletionEntry[];
  globals: string[];
  globalTypes: Record<string, string>;
  types: ProjectTypeIndex;
  catalogsByRoot: Map<string, { complete: boolean; callables: Record<"function" | "filter" | "test", Set<string>> }>;
  twigVersion?: string;
  symfonyVersion?: string;
  contexts: LoadedControllerContext[];
  packages: string[];
  packageVersions: Record<string, string>;
  references: Record<SymfonyReferenceKind, LoadedSymfonyReference[]>;
  referenceCatalogsComplete: Set<SymfonyReferenceKind>;
}
interface ComposerEnvironment { twigVersion?: string; symfonyVersion?: string; packages: string[]; packageVersions: Record<string, string>; }

function interopTypeName(value: unknown): string {
  if (!isRecord(value) || typeof value.kind !== "string") return "mixed";
  if ((value.kind === "primitive" || value.kind === "named") && typeof value.name === "string") return value.name;
  if ((value.kind === "union" || value.kind === "intersection") && Array.isArray(value.types)) {
    const types = value.types.slice(0, 32).map(interopTypeName);
    return types.includes("mixed") ? "mixed" : types.join(value.kind === "union" ? "|" : "&");
  }
  return "mixed";
}

function interopPayload(value: unknown, workspaceFolders: string[]): { projectRoot: string; contexts: LoadedControllerContext[]; types: LoadedProjectMetadata["types"] } | null {
  if (!isRecord(value) || !isRecord(value.hello) || value.hello.protocolVersion !== 1 || value.hello.providerId !== "php-companion"
    || typeof value.hello.projectId !== "string" || !workspaceFolders.includes(value.hello.projectId) || !Array.isArray(value.contexts) || !isRecord(value.types)) return null;
  const projectRoot = value.hello.projectId;
  const contexts = value.contexts.slice(0, 10_000).flatMap((entry): LoadedControllerContext[] => {
    if (!isRecord(entry) || typeof entry.template !== "string" || typeof entry.complete !== "boolean" || !Array.isArray(entry.variables) || !Array.isArray(entry.sources)) return [];
    const variables: Record<string, string> = {};
    const optionalVariables: string[] = [];
    const variableSources: NonNullable<LoadedControllerContext["variableSources"]> = {};
    for (const variable of entry.variables.slice(0, 10_000)) if (isRecord(variable) && typeof variable.name === "string") {
      variables[variable.name] = interopTypeName(variable.type);
      if (variable.optional === true) optionalVariables.push(variable.name);
      if (Array.isArray(variable.sources)) variableSources[variable.name] = variable.sources.slice(0, 10_000).flatMap((source) => isRecord(source)
        && typeof source.uri === "string" && typeof source.line === "number" && typeof source.character === "number"
        ? [{ uri: source.uri, line: Math.max(0, Math.floor(source.line)), character: Math.max(0, Math.floor(source.character)),
          ...(typeof source.start === "number" && typeof source.end === "number" && source.end > source.start
            ? { length: Math.floor(source.end - source.start) } : {}) }] : []);
    }
    const sources = entry.sources.slice(0, 10_000).flatMap((source): LoadedControllerContext["sources"] => {
      const location = isRecord(source) && isRecord(source.location) ? source.location : null;
      return location && typeof source.symbol === "string" && typeof location.uri === "string" && typeof location.line === "number"
        ? [{ controller: source.symbol, uri: location.uri, line: Math.max(0, Math.floor(location.line)), character: 0 }] : [];
    });
    return [{ projectRootUri: projectRoot, template: entry.template, complete: entry.complete, variables,
      ...(optionalVariables.length ? { optionalVariables } : {}), ...(Object.keys(variableSources).length ? { variableSources } : {}), sources }];
  });
  const types: LoadedProjectMetadata["types"] = {};
  for (const [name, entry] of Object.entries(value.types).slice(0, 250)) {
    if (!isRecord(entry) || !Array.isArray(entry.members)) continue;
    types[name] = { name, members: entry.members.slice(0, 10_000).flatMap((member) => {
      if (!isRecord(member) || typeof member.name !== "string" || (member.kind !== "property" && member.kind !== "method")) return [];
      const location = isRecord(member.location) && typeof member.location.uri === "string" && typeof member.location.line === "number"
        ? [{ uri: member.location.uri, line: Math.max(0, Math.floor(member.location.line)), character: typeof member.location.character === "number" ? Math.max(0, Math.floor(member.location.character)) : 0,
          length: typeof member.location.start === "number" && typeof member.location.end === "number" ? Math.max(0, Math.floor(member.location.end - member.location.start)) : undefined }]
        : undefined;
      return [{ name: member.name, kind: member.kind, type: interopTypeName(member.type), signature: typeof member.signature === "string" ? member.signature : undefined, sources: location }];
    }) };
  }
  return { projectRoot, contexts: contexts.map((context) => ({ ...context, types })), types };
}

export function getServerCapabilities(): InitializeResult["capabilities"] {
  return {
    textDocumentSync: TextDocumentSyncKind.Incremental,
    completionProvider: { triggerCharacters: ["%", "{", " ", ".", "|", "\"", "'", "/"] },
    definitionProvider: true, referencesProvider: true, renameProvider: { prepareProvider: true },
    documentSymbolProvider: true, selectionRangeProvider: true, documentFormattingProvider: true,
    hoverProvider: true, signatureHelpProvider: { triggerCharacters: ["(", ","] }, documentRangeFormattingProvider: true,
    semanticTokensProvider: { legend: embeddedSemanticTokenLegend, full: true, range: true },
    codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] }
  };
}

interface CachedModel { version: number; model: DocumentModel; }
export const MAX_DOCUMENT_LENGTH = 2_000_000;
export const MAX_INDEXED_FILE_BYTES = 2_000_000;
export const MAX_INDEXED_FILES = 20_000;

function toJavaScriptCompletionKind(kind: string): CompletionItemKind {
  if (kind === "method" || kind === "function") return CompletionItemKind.Function;
  if (kind === "class") return CompletionItemKind.Class;
  if (kind === "interface") return CompletionItemKind.Interface;
  if (kind === "module" || kind === "external module name") return CompletionItemKind.Module;
  if (kind === "property" || kind === "getter" || kind === "setter") return CompletionItemKind.Property;
  if (kind === "const" || kind === "let" || kind === "var") return CompletionItemKind.Variable;
  if (kind === "keyword") return CompletionItemKind.Keyword;
  return CompletionItemKind.Text;
}

export function startLanguageServer(options: TwigPlusServerOptions = {}): void {
  const connection = createConnection(ProposedFeatures.all);
  const documents = new TextDocuments(TextDocument);
  const cache = new Map<string, CachedModel>();
  const embeddedJavaScript = new EmbeddedJavaScriptService();
  const completionRegistry = new TwigCompletionRegistry();
  let projectMetadata: LoadedProjectMetadata = {
    completions: [], globals: [], globalTypes: {}, types: {}, catalogsByRoot: new Map(), contexts: [], packages: [], packageVersions: {},
    references: { route: [], asset: [], translation: [], form: [], security: [], fragment: [], importmap: [] },
    referenceCatalogsComplete: new Set()
  };
  const indexedDocuments = new Map<string, string>();
  let workspaceFolders: string[] = [];
  let workspaceQueue: Promise<void> = Promise.resolve();
  let workspaceReady: Promise<void> = workspaceQueue;
  let fullIndexTimer: NodeJS.Timeout | null = null;
  let fullIndexGate: { promise: Promise<void>; resolve: () => void } | null = null;
  let settings: TwigPlusSettings = {};
  let composerTwigVersion: string | undefined;
  const resourceSettings = new Map<string, TwigPlusSettings>();
  const folderSettings = new Map<string, TwigPlusSettings>();
  let diskContexts: LoadedControllerContext[] = [];
  const liveContextsByRoot = new Map<string, LoadedControllerContext[]>();
  const livePayloadFingerprints = new Map<string, string>();
  let diskTypes: LoadedProjectMetadata["types"] = {};
  const liveTypesByRoot = new Map<string, LoadedProjectMetadata["types"]>();
  let contextIndex = new ProjectContextIndex([]);
  let supportsConfiguration = false;
  let workspaceModelCache: ReturnType<typeof createWorkspaceModel> | null = null;
  let templateNamespacesByRoot = new Map<string, TemplateNamespaces>();
  let indexGeneration = 0;
  let formatRequestSequence = 0;
  const activeFormatRequests = new Map<string, AbortController>();
  const diagnosticTimers = new Map<string, NodeJS.Timeout>();
  const diagnosticGenerations = new Map<string, number>();
  let republishDiagnostics: (() => void) | null = null;
  const settingsFor = (uri: string): TwigPlusSettings => resourceSettings.get(uri) ??
    [...folderSettings.entries()].filter(([folder]) => uri === folder || uri.startsWith(folder + "/")).sort((a, b) => b[0].length - a[0].length)[0]?.[1] ?? settings;
  const permitsSymfonyReference = (kind: SymfonyReferenceKind, mode: "auto" | "on" | "off") =>
    mode === "on" || (mode === "auto" && completionRegistry.permits("symfony-bridge") && completionRegistry.hasAnyPackage(requiredSymfonyPackages(kind)));
  const twigVersionFor = (uri: string) => settingsFor(uri).twig?.version ?? projectMetadata.twigVersion ?? composerTwigVersion;
  const contextFor = (uri: string) => contextIndex.get(uri);
  const namespaceFor = (uri: string): TemplateNamespaces => templateNamespacesByRoot.get(workspaceRootFor(uri, workspaceFolders) ?? "") ?? {};
  const rebuildContextIndex = () => {
    const previous = contextIndex;
    const templatesByRoot = new Map(workspaceFolders.map((rootUri) => [rootUri, [] as string[]]));
    for (const uri of indexedDocuments.keys()) {
      const root = workspaceRootFor(uri, workspaceFolders);
      if (!root) continue;
      try { templatesByRoot.get(root)!.push(decodeURIComponent(uri.slice(root.replace(/\/$/, "").length + 1))); }
      catch { /* Invalid encoded template URI. */ }
    }
    contextIndex = new ProjectContextIndex(projectMetadata.contexts, workspaceFolders.map((rootUri) => ({
      rootUri, templates: templatesByRoot.get(rootUri)!, roots: settingsFor(rootUri).templates?.roots,
      namespaces: templateNamespacesByRoot.get(rootUri)
    })));
    for (const document of documents.all()) if (JSON.stringify(previous.get(document.uri)) !== JSON.stringify(contextIndex.get(document.uri))) {
      cache.delete(document.uri);
      scheduleDiagnostics(document, 0);
    }
  };

  const modelFor = (document: TextDocument): DocumentModel | null => {
    if (document.getText().length > MAX_DOCUMENT_LENGTH) return null;
    const cached = cache.get(document.uri);
    if (cached?.version === document.version) return cached.model;
    const documentSettings = settingsFor(document.uri);
    const legacyUnresolved = documentSettings.diagnostics?.unresolvedNames ?? options.diagnoseUnresolvedNames;
    const context = contextFor(document.uri);
    const catalog = projectMetadata.catalogsByRoot.get(workspaceRootFor(document.uri, workspaceFolders) ?? "");
    const model = createDocumentModel(parseDocument(document.getText()), {
      globals: [...(documentSettings.diagnostics?.globals ?? options.globals ?? []), ...projectMetadata.globals, ...Object.keys(context?.variables ?? {})],
      unresolvedNameMode: documentSettings.diagnostics?.unresolvedNameMode ?? (legacyUnresolved === undefined ? "safe" : legacyUnresolved ? "strict" : "off"),
      contextComplete: context?.complete,
      catalogComplete: catalog?.complete,
      projectCallables: catalog?.callables
    });
    cache.set(document.uri, { version: document.version, model });
    return model;
  };
  const workspaceFor = () => workspaceModelCache ??= createWorkspaceModel(
    [...indexedDocuments.entries()].map(([uri, source]) => ({ uri, source })),
    options.resolveTemplate ?? ((from, reference) => resolveWorkspaceTemplate(from, reference, workspaceFolders, indexedDocuments, settingsFor(from).templates?.roots, namespaceFor(from)))
  );
  const refreshIndex = async () => {
    const generation = ++indexGeneration;
    const discoveredNamespaces = await readSymfonyTemplateNamespaces(workspaceFolders);
    const disk = await readWorkspaceIndex(workspaceFolders, (folder) => [
      ...(settingsFor(folder).templates?.roots?.length ? settingsFor(folder).templates!.roots! : DEFAULT_TEMPLATE_ROOTS),
      ...Object.values(discoveredNamespaces.get(folder) ?? {}).flat()
    ]);
    if (generation !== indexGeneration) return;
    indexedDocuments.clear();
    templateNamespacesByRoot = discoveredNamespaces;
    for (const [uri, source] of disk) indexedDocuments.set(uri, source);
    for (const document of documents.all()) {
      if (document.getText().length <= MAX_DOCUMENT_LENGTH) indexedDocuments.set(document.uri, document.getText());
    }
    workspaceModelCache = null;
    projectMetadata = await readProjectCompletionMetadata(workspaceFolders);
    cache.clear(); // Open documents may have been analyzed against the previous catalog.
    diskContexts = projectMetadata.contexts;
    diskTypes = projectMetadata.types;
    projectMetadata.contexts = mergeProjectContexts([...diskContexts, ...[...liveContextsByRoot.values()].flat()]);
    rebuildContextIndex();
    projectMetadata.types = Object.assign({}, diskTypes, ...liveTypesByRoot.values());
    completionRegistry.replaceProject(projectMetadata.completions);
    const composer = await readComposerEnvironment(workspaceFolders);
    composerTwigVersion = composer.twigVersion;
    completionRegistry.setPackages([...projectMetadata.packages, ...composer.packages]);
    completionRegistry.setPackageVersions({ ...composer.packageVersions, ...projectMetadata.packageVersions });
    const configuredVersion = workspaceFolders.map((folder) => settingsFor(folder).twig?.version).find(Boolean);
    connection.console.info(`Twig language specification: ${configuredVersion ?? projectMetadata.twigVersion ?? composer.twigVersion ?? "3.x latest (version unknown)"}.`);
    const message = `Indexed ${indexedDocuments.size.toLocaleString()} Twig files.`;
    if (indexedDocuments.size >= MAX_INDEXED_FILES) connection.console.warn(`${message} The ${MAX_INDEXED_FILES.toLocaleString()} file safety limit was reached.`);
    else connection.console.info(message);
  };
  const refreshUris = async (uris: string[]) => {
    for (const uri of uris) {
      const open = documents.get(uri);
      if (open) {
        if (open.getText().length <= MAX_DOCUMENT_LENGTH) indexedDocuments.set(uri, open.getText());
        else indexedDocuments.delete(uri);
        continue;
      }
      if (!uri.startsWith("file:")) { indexedDocuments.delete(uri); continue; }
      try {
        const file = fileURLToPath(uri);
        if (!isInTemplateRoots(file, workspaceFolders, [...(settingsFor(uri).templates?.roots ?? DEFAULT_TEMPLATE_ROOTS), ...Object.values(namespaceFor(uri)).flat()])) { indexedDocuments.delete(uri); continue; }
        if ((await stat(file)).size <= MAX_INDEXED_FILE_BYTES) indexedDocuments.set(uri, await readFile(file, "utf8"));
        else indexedDocuments.delete(uri);
      }
      catch { indexedDocuments.delete(uri); }
    }
    workspaceModelCache = null;
    rebuildContextIndex();
  };
  const scheduleWorkspace = (task: () => Promise<void>) => {
    workspaceQueue = workspaceQueue
      .catch((error) => connection.console.error(`Previous workspace indexing failed: ${formatError(error)}`))
      .then(task)
      .then(() => republishDiagnostics?.())
      .catch((error) => connection.console.error(`Workspace indexing failed: ${formatError(error)}`));
    workspaceReady = workspaceQueue;
  };
  const scheduleFullIndex = (delayMs = 50) => {
    if (fullIndexTimer) clearTimeout(fullIndexTimer);
    if (!fullIndexGate) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      fullIndexGate = { promise, resolve };
      workspaceReady = promise;
    }
    fullIndexTimer = setTimeout(() => {
      fullIndexTimer = null;
      const gate = fullIndexGate;
      fullIndexGate = null;
      scheduleWorkspace(async () => {
        await refreshFolderSettings();
        await refreshIndex();
      });
      void workspaceQueue.finally(() => gate?.resolve());
    }, delayMs);
  };

  connection.onInitialize((params): InitializeResult => {
    workspaceFolders = (params.workspaceFolders ?? []).map((folder) => folder.uri);
    supportsConfiguration = Boolean(params.capabilities.workspace?.configuration);
    return { capabilities: getServerCapabilities() };
  });
  connection.onInitialized(() => {
    setTimeout(() => {
      void formatTwigWithResult("", {
        profile: "phpstorm", indentSize: 2, printWidth: 100, useTabs: false,
        twigTagSpacing: true, htmlAttributeWrap: "auto", preserveSingleLineBlocks: true,
        lineBreakAfterTwigControlTag: true
      }).catch((error) => connection.console.warn(`Formatter prewarm failed: ${formatError(error)}`));
    }, 0);
    scheduleFullIndex();
  });
  connection.onDidChangeConfiguration((change) => {
    const received = isRecord(change.settings) && "twigPlus" in change.settings ? change.settings.twigPlus : change.settings;
    settings = isRecord(received) ? received as TwigPlusSettings : {};
    cache.clear();
    resourceSettings.clear();
    folderSettings.clear();
    workspaceModelCache = null;
    scheduleFullIndex();
    for (const document of documents.all()) scheduleDiagnostics(document, 0);
  });
  connection.onNotification("twigPlus/updatePhpContexts", (payload: unknown) => {
    if (!isRecord(payload) || !isRecord(payload.hello) || typeof payload.hello.projectId !== "string"
      || !workspaceFolders.includes(payload.hello.projectId)) return;
    const fingerprint = `${typeof payload.hello.snapshotVersion === "string" ? payload.hello.snapshotVersion : ""}:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`;
    if (livePayloadFingerprints.get(payload.hello.projectId) === fingerprint) return;
    const loaded = interopPayload(payload, workspaceFolders); if (!loaded) return;
    const previousIndex = contextIndex;
    const previousTypes = JSON.stringify(liveTypesByRoot.get(loaded.projectRoot));
    liveContextsByRoot.set(loaded.projectRoot, loaded.contexts);
    liveTypesByRoot.set(loaded.projectRoot, loaded.types);
    livePayloadFingerprints.set(loaded.projectRoot, fingerprint);
    projectMetadata.contexts = mergeProjectContexts([...diskContexts, ...[...liveContextsByRoot.values()].flat()]);
    rebuildContextIndex();
    projectMetadata.types = Object.assign({}, diskTypes, ...liveTypesByRoot.values());
    const typesChanged = previousTypes !== JSON.stringify(loaded.types);
    const open = documents.all();
    for (const uri of changedContextDocuments(previousIndex, contextIndex, loaded.projectRoot, open.map((document) => document.uri), typesChanged)) {
      const document = documents.get(uri); if (!document) continue;
      cache.delete(uri);
      scheduleDiagnostics(document, 0);
    }
  });
  connection.onRequest("twigPlus/symfonyRouteRenameEdits", async (params: unknown, cancellation) => {
    if (!isRecord(params) || typeof params.rootUri !== "string" || typeof params.oldName !== "string"
      || typeof params.newName !== "string" || !/^[A-Za-z0-9_.:-]+$/.test(params.oldName)
      || !/^[A-Za-z0-9_.:-]+$/.test(params.newName) || !workspaceFolders.includes(params.rootUri)) return { complete: false, edits: [] };
    const rootUri = params.rootUri; const oldName = params.oldName;
    const rootPath = workspacePathForUri(rootUri); if (!rootPath) return { complete: false, edits: [] };
    await workspaceReady;
    const open = new Map(documents.all().map((document) => [document.uri, document.getText()]));
    return collectSymfonyRouteRenameEdits(rootPath, oldName, open, () => cancellation.isCancellationRequested,
      { maxFiles: MAX_INDEXED_FILES, maxFileBytes: MAX_INDEXED_FILE_BYTES },
      (file) => workspaceUriForPath(rootUri, rootPath, file));
  });
  connection.onDidChangeWatchedFiles((event) => {
    if (event.changes.some((change) => change.uri.endsWith("/.twig-plus/symfony-metadata.json") || /\/config\/(?:packages|symfony\/packages)\/twig\.ya?ml$/.test(change.uri) || /\/src\/Twig\/[^/]+\.php$/.test(change.uri))) scheduleFullIndex();
    else scheduleWorkspace(() => refreshUris(event.changes.map((change) => change.uri)));
  });

  const publishDiagnostics = async (document: TextDocument, generation: number) => {
    const version = document.version;
    const model = modelFor(document);
    if (!model) {
      connection.sendDiagnostics({ uri: document.uri, diagnostics: [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        message: `TwigPlus skipped semantic analysis because this document exceeds ${MAX_DOCUMENT_LENGTH.toLocaleString()} characters.`,
        severity: DiagnosticSeverity.Information, source: "TwigPlus", code: "document-too-large"
      }] });
      return;
    }
    const documentSettings = settingsFor(document.uri);
    const workspaceContext = getWorkspaceContext(document.uri, workspaceFolders, indexedDocuments);
    const roots = documentSettings.templates?.roots?.length ? documentSettings.templates.roots : DEFAULT_TEMPLATE_ROOTS;
    const javascriptDiagnostics = await embeddedJavaScript.getDiagnostics(
      document.uri,
      document.version,
      model.document
    );
    const syntaxDiagnostics = analyzeHybridDiagnostics(model.document, workspaceContext.paths, workspaceContext.current, roots, namespaceFor(document.uri));
    const symfonyMode = documentSettings.symfony?.reference ?? "auto";
    const symfonyDiagnostics = collectSymfonyReferences(document.getText()).filter((reference) =>
      projectMetadata.referenceCatalogsComplete.has(reference.kind)
      && permitsSymfonyReference(reference.kind, symfonyMode)
      && !projectMetadata.references[reference.kind].some((entry) => entry.name === reference.prefix));
    const configuredTwigVersion = twigVersionFor(document.uri);
    const versionDiagnostics = configuredTwigVersion ? [
      ...model.references.flatMap((reference) => {
        const kind = reference.role === "function-call" ? "function" : reference.role === "filter" ? "filter" : reference.role === "test" ? "test" : null;
        const latest = kind ? getTwigCallable(kind, reference.name) : reference.role === "operator" ? getTwigOperator(reference.name) : undefined;
        const selected = kind ? getTwigCallable(kind, reference.name, configuredTwigVersion) : reference.role === "operator" ? getTwigOperator(reference.name, configuredTwigVersion) : undefined;
        return latest && !selected ? [{ ...reference, name: reference.name }] : [];
      }),
      ...model.document.children.flatMap((node) => {
        if (node.kind !== "TwigTag" || !node.tagName || !getTwigTag(node.tagName) || getTwigTag(node.tagName, configuredTwigVersion)) return [];
        const relative = node.raw.indexOf(node.tagName);
        const start = node.start + Math.max(0, relative);
        return [{ start, end: start + node.tagName.length, name: node.tagName }];
      })
    ] : [];
    if (documents.get(document.uri)?.version !== version || diagnosticGenerations.get(document.uri) !== generation) return;
    connection.sendDiagnostics({ uri: document.uri, diagnostics: [
      ...syntaxDiagnostics.map((diagnostic) => ({
          range: toRange(document, diagnostic), message: diagnostic.message, source: "TwigPlus", code: diagnostic.code ?? getTwigDiagnosticCode(diagnostic.message),
        severity: diagnostic.severity === "error" ? DiagnosticSeverity.Error : diagnostic.severity === "warning" ? DiagnosticSeverity.Warning : DiagnosticSeverity.Hint
      })),
      ...model.diagnostics.map((diagnostic) => ({
      range: toRange(document, diagnostic), message: diagnostic.message, code: diagnostic.code,
      source: "TwigPlus Semantic", severity: diagnostic.severity === "error" ? DiagnosticSeverity.Error : diagnostic.severity === "warning" ? DiagnosticSeverity.Warning : DiagnosticSeverity.Information
      })),
      ...symfonyDiagnostics.map((reference) => ({
        range: toRange(document, reference), message: `Unknown Symfony ${reference.kind} '${reference.prefix}'.`,
        code: `unknown-symfony-${reference.kind}`, source: "TwigPlus Symfony", severity: DiagnosticSeverity.Warning
      })),
      ...versionDiagnostics.map((diagnostic) => ({
        range: toRange(document, diagnostic), message: `Twig ${configuredTwigVersion} does not support '${diagnostic.name}'.`,
        code: "twig-version-mismatch", source: "TwigPlus Version", severity: DiagnosticSeverity.Warning
      })),
      ...javascriptDiagnostics.map((diagnostic) => ({
        range: toRange(document, diagnostic.range), message: diagnostic.message, code: diagnostic.code,
        source: "TwigPlus JavaScript", severity: DiagnosticSeverity.Error
      }))
    ] });
  };
  function scheduleDiagnostics(document: TextDocument, delayMs = 200): void {
    const generation = (diagnosticGenerations.get(document.uri) ?? 0) + 1;
    diagnosticGenerations.set(document.uri, generation);
    const existing = diagnosticTimers.get(document.uri); if (existing) clearTimeout(existing);
    diagnosticTimers.set(document.uri, setTimeout(() => {
      diagnosticTimers.delete(document.uri);
      void publishDiagnostics(document, generation);
    }, delayMs));
  }
  async function refreshResourceSettings(document: TextDocument): Promise<void> {
    if (!supportsConfiguration) return;
    try {
      const value = await connection.workspace.getConfiguration({ scopeUri: document.uri, section: "twigPlus" });
      if (isRecord(value)) resourceSettings.set(document.uri, normalizeSettings(value as TwigPlusSettings));
      cache.delete(document.uri); scheduleDiagnostics(document, 0);
    } catch (error) { connection.console.warn(`Unable to load resource settings for ${document.uri}: ${formatError(error)}`); }
  }
  async function refreshFolderSettings(): Promise<void> {
    if (!supportsConfiguration) return;
    await Promise.all(workspaceFolders.map(async (folder) => {
      try {
        const value = await connection.workspace.getConfiguration({ scopeUri: folder, section: "twigPlus" });
        if (isRecord(value)) folderSettings.set(folder, normalizeSettings(value as TwigPlusSettings));
      } catch (error) { connection.console.warn(`Unable to load workspace-folder settings for ${folder}: ${formatError(error)}`); }
    }));
  }
  republishDiagnostics = () => { for (const document of documents.all()) scheduleDiagnostics(document, 0); };
  documents.onDidOpen((event) => { const existed = indexedDocuments.has(event.document.uri); updateOpenDocumentIndex(event.document, indexedDocuments); if (!existed) rebuildContextIndex(); workspaceModelCache = null; scheduleDiagnostics(event.document, 0); void refreshResourceSettings(event.document); });
  documents.onDidChangeContent((event) => { cache.delete(event.document.uri); embeddedJavaScript.delete(event.document.uri); const existed = indexedDocuments.has(event.document.uri); updateOpenDocumentIndex(event.document, indexedDocuments); if (existed !== indexedDocuments.has(event.document.uri)) rebuildContextIndex(); workspaceModelCache = null; scheduleDiagnostics(event.document); });
  documents.onDidClose((event) => {
    cache.delete(event.document.uri); embeddedJavaScript.delete(event.document.uri);
    const timer = diagnosticTimers.get(event.document.uri); if (timer) clearTimeout(timer);
    diagnosticTimers.delete(event.document.uri); diagnosticGenerations.delete(event.document.uri);
    resourceSettings.delete(event.document.uri);
    activeFormatRequests.get(event.document.uri)?.abort(); activeFormatRequests.delete(event.document.uri);
    scheduleWorkspace(() => refreshUris([event.document.uri])); connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
  });

  connection.onCompletion(async (params) => {
    const completionStarted = performance.now();
    const document = documents.get(params.textDocument.uri); if (!document) return [];
    await workspaceReady;
    const model = modelFor(document); if (!model) return [];
    const offset = document.offsetAt(params.position);
    const lineStart = document.offsetAt({ line: params.position.line, character: 0 });
    const symfonyMatch = getSymfonyReferenceMatch(document.getText(), offset);
    const symfonyMode = settingsFor(document.uri).symfony?.reference ?? "auto";
    if (symfonyMatch && symfonyMode !== "off") {
      await workspaceReady;
      if (!permitsSymfonyReference(symfonyMatch.kind, symfonyMode)) return [];
      const range = { start: document.positionAt(symfonyMatch.start), end: document.positionAt(symfonyMatch.end) };
      return projectMetadata.references[symfonyMatch.kind]
        .filter((entry) => entry.name.toLowerCase().includes(symfonyMatch.prefix.toLowerCase()))
        .map((entry) => ({
          label: entry.name,
          detail: entry.detail ?? `Symfony ${symfonyMatch.kind}`,
          kind: symfonyMatch.kind === "asset" ? CompletionItemKind.File : CompletionItemKind.Reference,
          textEdit: TextEdit.replace(range, entry.name)
        }));
    }
    const templateMatch = getTemplateReferenceMatch(document.getText().slice(lineStart, offset));
    if (templateMatch) {
      await workspaceReady;
      const workspaceContext = getWorkspaceContext(document.uri, workspaceFolders, indexedDocuments);
      const documentSettings = settingsFor(document.uri);
      const roots = documentSettings.templates?.roots?.length ? documentSettings.templates.roots : DEFAULT_TEMPLATE_ROOTS;
      const candidates = collectTemplateCompletionCandidates(workspaceContext.paths, templateMatch.prefix, workspaceContext.current, roots, namespaceFor(document.uri));
      const range = { start: document.positionAt(offset - templateMatch.prefix.length), end: params.position };
      const result = candidates.map((label) => ({ label, detail: "Twig template", kind: CompletionItemKind.File, textEdit: TextEdit.replace(range, label) }));
      connection.console.info(`[completion] template ${result.length} items ${(performance.now() - completionStarted).toFixed(1)}ms`);
      return result;
    }
    const scriptCompletions = await embeddedJavaScript.getCompletions(document.uri, document.version, model.document, offset, {
      triggerCharacter: params.context?.triggerCharacter
    });
    if (scriptCompletions !== null) return scriptCompletions.map((item) => ({
      label: item.label,
      detail: item.detail,
      sortText: item.sortText,
      kind: toJavaScriptCompletionKind(item.kind),
      insertText: item.snippet ?? item.insertText,
      insertTextFormat: item.snippet ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
      textEdit: item.replacement ? TextEdit.replace(toRange(document, item.replacement), item.snippet ?? item.insertText ?? item.label) : undefined
    }));
    const context = getHybridTokenContextAtOffset(model.document, offset);
    if (context.kind === "html" || context.kind === "comment" || context.stringLike || context.hashKeyLike) return [];
    const source = document.getText();
    const member = getTwigMemberContext(source, offset);
    if (member) {
      const range = { start: document.positionAt(member.start), end: params.position };
      if (member.path.length === 1 && member.path[0] === "app" && completionRegistry.permits("symfony-bridge") && !projectMetadata.globalTypes.app) return SYMFONY_APP_MEMBERS.filter((name) => name.startsWith(member.prefix.toLowerCase())).map((name) => ({
          label: name, detail: "Symfony app property", kind: CompletionItemKind.Property, sortText: `000_${name}`, textEdit: TextEdit.replace(range, name)
        }));
      const controllerContext = contextFor(document.uri);
      const effectiveTypes = { ...projectMetadata.globalTypes, ...(controllerContext?.variables ?? {}) };
      return resolveProjectMembers(member.path, effectiveTypes, controllerContext?.types ?? projectMetadata.types).filter((entry) => entry.name.toLowerCase().startsWith(member.prefix.toLowerCase())).map((entry) => ({
        label: entry.name, detail: [entry.signature ?? `Project ${entry.kind}`, entry.type].filter(Boolean).join(" · "),
        documentation: entry.documentation, kind: entry.kind === "method" ? CompletionItemKind.Method : CompletionItemKind.Property,
        sortText: `000_${entry.name}`, textEdit: TextEdit.replace(range, entry.name)
      }));
    }
    const expressionPrefix = getTwigExpressionPrefix(source, offset).toLowerCase();
    const catalog = getTwigCompletions(document, model.document, offset, completionRegistry, twigVersionFor(document.uri));
    const symbols = model.getVisibleSymbolsAt(offset).filter((symbol) => symbol.name.toLowerCase().includes(expressionPrefix)).map((symbol) => ({
      label: symbol.name, detail: `Twig ${symbol.kind}`,
      sortText: `000_${symbol.name.toLowerCase()}`,
      kind: symbol.kind === "macro" ? CompletionItemKind.Function : symbol.kind === "import" ? CompletionItemKind.Module : CompletionItemKind.Variable
    }));
    const globalSymbols = projectMetadata.globals.filter((name) => name.toLowerCase().includes(expressionPrefix)).map((name) => ({
      label: name, detail: "Project Twig global", sortText: `010_${name.toLowerCase()}`, kind: CompletionItemKind.Variable
    }));
    const controllerContext = contextFor(document.uri);
    const contextSymbols = Object.keys(controllerContext?.variables ?? {}).filter((name) => name.toLowerCase().includes(expressionPrefix)).map((name) => ({
      label: name, detail: `Controller variable${controllerContext?.optionalVariables?.includes(name) ? " (optional)" : ""}: ${controllerContext?.variables[name] ?? "mixed"}`,
      sortText: `001_${name.toLowerCase()}`, kind: CompletionItemKind.Variable
    }));
    const symfonyGlobals = completionRegistry.permits("symfony-bridge") && "app".includes(expressionPrefix)
      ? [{ label: "app", detail: "Symfony Twig global", sortText: "005_app", kind: CompletionItemKind.Variable }] : [];
    const result = [...catalog, ...symbols, ...contextSymbols, ...symfonyGlobals, ...globalSymbols].filter((item, index, all) => all.findIndex((candidate) => candidate.label === item.label) === index);
    connection.console.info(`[completion] twig ${result.length} items ${(performance.now() - completionStarted).toFixed(1)}ms`);
    return result;
  });
  connection.onHover(async (params): Promise<Hover | null> => {
    const document = documents.get(params.textDocument.uri); if (!document) return null;
    const model = modelFor(document); if (!model) return null;
    const offset = document.offsetAt(params.position);
    const symfonyReference = getSymfonyReferenceAtOffset(document.getText(), offset);
    if (symfonyReference) {
      await workspaceReady;
      const mode = settingsFor(document.uri).symfony?.reference ?? "auto";
      const entry = permitsSymfonyReference(symfonyReference.kind, mode)
        ? projectMetadata.references[symfonyReference.kind].find((item) => item.name === symfonyReference.prefix) : undefined;
      if (entry) return {
        contents: { kind: MarkupKind.Markdown, value: [`**Symfony ${symfonyReference.kind}**`, `\`${entry.name}\``, entry.detail, entry.documentation].filter(Boolean).join("\n\n") },
        range: toRange(document, symfonyReference)
      };
    }
    const script = await embeddedJavaScript.getHover(document.uri, document.version, model.document, offset);
    if (script) return { contents: { kind: MarkupKind.Markdown, value: script.contents }, range: toRange(document, script.range) };
    const context = getHybridTokenContextAtOffset(model.document, offset);
    if (context.kind === "html" || context.kind === "comment") return null;
    const word = wordAt(document.getText(), offset); if (!word) return null;
    const symbol = symbolAt(model, offset) ?? model.getVisibleSymbolsAt(offset).find((item) => item.name === word.value);
    if (symbol) {
      const signature = signatureForSymbol(symbol);
      return { contents: { kind: MarkupKind.Markdown, value: `\`\`\`twig\n${signature}\n\`\`\`\nTwig ${symbol.kind}` }, range: toRange(document, word) };
    }
    const controllerContext = contextFor(document.uri);
    const memberContext = getTwigMemberContext(document.getText(), word.end);
    const member = memberContext && memberContext.prefix === word.value && controllerContext
      ? resolveProjectMembers(memberContext.path, { ...projectMetadata.globalTypes, ...controllerContext.variables }, controllerContext.types ?? projectMetadata.types)
        .find((item) => item.name === word.value) : undefined;
    if (member) {
      const signature = member.signature ? `${member.signature}${member.type && member.type !== "unknown" ? `: ${member.type}` : ""}`
        : `${member.name}: ${member.type ?? "mixed"}`;
      return { contents: { kind: MarkupKind.Markdown, value: `\`\`\`twig\n${signature}\n\`\`\`\nController ${member.kind}` }, range: toRange(document, word) };
    }
    if (Object.hasOwn(controllerContext?.variables ?? {}, word.value)) {
      const optional = controllerContext?.optionalVariables?.includes(word.value) ? " (optional)" : "";
      return { contents: { kind: MarkupKind.Markdown, value: `\`\`\`twig\n${word.value}: ${controllerContext!.variables[word.value]}\n\`\`\`\nController variable${optional}` }, range: toRange(document, word) };
    }
    const entry = getTwigCatalogEntry(word.value, completionRegistry, undefined, twigVersionFor(document.uri)); if (!entry) return null;
    const heading = entry.signature ?? entry.name;
    return { contents: { kind: MarkupKind.Markdown, value: [`\`\`\`twig\n${heading}\n\`\`\``, entry.detail, entry.documentation].filter(Boolean).join("\n\n") }, range: toRange(document, word) };
  });
  connection.onSignatureHelp(async (params): Promise<SignatureHelp | null> => {
    const document = documents.get(params.textDocument.uri); if (!document) return null;
    const model = modelFor(document); if (!model) return null;
    const offset = document.offsetAt(params.position);
    const script = await embeddedJavaScript.getSignatureHelp(document.uri, document.version, model.document, offset);
    if (script) return { signatures: [{ label: script.label, documentation: script.documentation, parameters: script.parameters.map((label) => ({ label })) }], activeSignature: 0, activeParameter: script.activeParameter };
    const call = callAt(document.getText(), offset); if (!call) return null;
    const memberContext = getTwigMemberContext(document.getText(), call.start + call.name.length);
    const controllerContext = contextFor(document.uri);
    const projectMethod = memberContext && memberContext.prefix === call.name && controllerContext
      ? resolveProjectMembers(memberContext.path, { ...projectMetadata.globalTypes, ...controllerContext.variables }, controllerContext.types ?? projectMetadata.types)
        .find((item) => item.name === call.name && item.kind === "method" && item.signature) : undefined;
    if (projectMethod?.signature) return { signatures: [{ label: projectMethod.signature, parameters: parametersFromSignature(projectMethod.signature).map((label) => ({ label })) }],
      activeSignature: 0, activeParameter: Math.min(call.activeParameter, Math.max(0, parametersFromSignature(projectMethod.signature).length - 1)) };
    const visible = model.getVisibleSymbolsAt(offset).find((item) => item.name === call.name && item.kind === "macro");
    const entry = getTwigCatalogEntry(call.name, completionRegistry, ["function", "filter", "test"], twigVersionFor(document.uri));
    let label = visible ? signatureForSymbol(visible) : entry?.signature;
    if (!label) {
      await workspaceReady;
      const definition = workspaceFor().getDefinition(document.uri, call.start);
      const definitionModel = definition ? workspaceFor().getDocument(definition.uri) : null;
      const definitionSymbol = definitionModel && definition ? definitionModel.getSymbolAt(definition.start) : null;
      if (definitionModel && definitionSymbol?.kind === "macro") label = signatureForSymbol(definitionSymbol);
    }
    if (!label) return null;
    const parameters = parametersFromSignature(label);
    return { signatures: [{ label, documentation: entry?.documentation, parameters: parameters.map((parameter) => ({ label: parameter })) }], activeSignature: 0, activeParameter: Math.min(call.activeParameter, Math.max(0, parameters.length - 1)) };
  });
  connection.onDefinition(async (params): Promise<Location | Location[] | null> => {
    const document = documents.get(params.textDocument.uri); if (!document) return null;
    const model = modelFor(document); if (!model) return null;
    const offset = document.offsetAt(params.position);
    const script = await embeddedJavaScript.getDefinition(document.uri, document.version, model.document, offset);
    if (script) return { uri: document.uri, range: toRange(document, script.range) };
    await workspaceReady;
    const symfonyReference = getSymfonyReferenceAtOffset(document.getText(), offset);
    if (symfonyReference) {
      const mode = settingsFor(document.uri).symfony?.reference ?? "auto";
      const entry = permitsSymfonyReference(symfonyReference.kind, mode)
        ? projectMetadata.references[symfonyReference.kind].find((item) => item.name === symfonyReference.prefix) : undefined;
      if (entry?.source) return {
        uri: entry.source.uri,
        range: { start: { line: entry.source.line, character: entry.source.character }, end: { line: entry.source.line, character: entry.source.character + entry.name.length } }
      };
    }
    const workspaceLocation = workspaceFor().getDefinition(document.uri, offset);
    if (workspaceLocation) {
      const target = documentForUri(workspaceLocation.uri, documents, indexedDocuments);
      if (target) return { uri: workspaceLocation.uri, range: toRange(target, workspaceLocation) };
    }
    const contextWord = wordAt(document.getText(), offset);
    const controllerContext = contextFor(document.uri);
    const contextReference = model.getReferenceAt(offset);
    const memberContext = contextWord && (contextReference?.role === "member" || contextReference?.role === "method-call") && contextReference.name === contextWord.value
      ? getTwigMemberContext(document.getText(), contextWord.end) : null;
    // A member token alone does not prove that its receiver is the PHP context
    // variable: local Twig declarations may shadow the same root name.
    const receiverReference = memberContext
      ? model.getReferenceAt(memberContext.start - memberContext.path.join(".").length - 1) : null;
    const projectMember = memberContext && controllerContext && receiverReference?.role === "variable-read"
      && !receiverReference.resolvedSymbolId
      ? resolveProjectMembers(memberContext.path, { ...projectMetadata.globalTypes, ...controllerContext.variables }, controllerContext.types ?? projectMetadata.types)
        .find((member) => member.name === contextWord?.value)
      : undefined;
    if (projectMember?.sources?.length) return projectMember.sources.map((source) => ({
      uri: source.uri,
      range: { start: { line: source.line, character: source.character }, end: { line: source.line, character: source.character + (source.length ?? contextWord!.value.length) } }
    }));
    const contextVariable = contextWord && contextReference?.role === "variable-read" && !contextReference.resolvedSymbolId
      && Object.hasOwn(controllerContext?.variables ?? {}, contextWord.value) ? contextWord.value : undefined;
    const variableSources = contextVariable ? controllerContext?.variableSources?.[contextVariable] ?? [] : [];
    if (variableSources.length) {
      const definitions = variableSources.map((source) => ({
        uri: source.uri,
        range: { start: { line: source.line, character: source.character },
          end: { line: source.line, character: source.character + (source.length ?? contextVariable!.length) } }
      }));
      return definitions.length === 1 ? definitions[0]! : definitions;
    }
    const contextSource = contextVariable ? controllerContext?.sources[0] : undefined;
    if (contextSource) return {
      uri: contextSource.uri,
      range: { start: { line: contextSource.line, character: contextSource.character }, end: { line: contextSource.line, character: contextSource.character } }
    };
    const target = symbolAt(model, offset);
    return target ? { uri: document.uri, range: toRange(document, target.nameRange) } : null;
  });
  connection.onReferences(async (params, cancellation): Promise<Location[]> => {
    const document = documents.get(params.textDocument.uri); if (!document) return [];
    await workspaceReady;
    const workspaceLocations = await workspaceFor().findReferencesAsync(document.uri, document.offsetAt(params.position), params.context.includeDeclaration, () => cancellation.isCancellationRequested);
    if (workspaceLocations.length) return workspaceLocations.flatMap((item) => {
      const target = documentForUri(item.uri, documents, indexedDocuments); return target ? [{ uri: item.uri, range: toRange(target, item) }] : [];
    });
    const model = modelFor(document); if (!model) return [];
    const target = symbolAt(model, document.offsetAt(params.position)); if (!target) return [];
    const locations = model.findReferences(target).map((reference) => ({ uri: document.uri, range: toRange(document, reference) }));
    if (params.context.includeDeclaration) locations.unshift({ uri: document.uri, range: toRange(document, target.nameRange) });
    return locations;
  });
  connection.onPrepareRename(async (params): Promise<Range | null> => {
    const document = documents.get(params.textDocument.uri); if (!document) return null;
    const model = modelFor(document); if (!model) return null;
    const offset = document.offsetAt(params.position);
    const script = await embeddedJavaScript.prepareRename(document.uri, document.version, model.document, offset);
    if (script) return toRange(document, script);
    const contextWord = wordAt(document.getText(), offset); const contextReference = model.getReferenceAt(offset); const controllerContext = contextFor(document.uri);
    if (contextWord && contextReference?.role === "variable-read" && !contextReference.resolvedSymbolId && controllerContext?.complete
      && (controllerContext.variableSources?.[contextWord.value]?.length ?? 0) > 0) return toRange(document, contextWord);
    const target = symbolAt(model, offset);
    if (target) return toRange(document, target.nameRange);
    await workspaceReady;
    const reference = model.getReferenceAt(offset);
    return (reference?.role === "function-call" || reference?.role === "method-call") && workspaceFor().getDefinition(document.uri, offset) ? toRange(document, reference) : null;
  });
  connection.onRenameRequest(async (params, cancellation) => {
    const document = documents.get(params.textDocument.uri); if (!document) return null;
    const model = modelFor(document); if (!model) return null;
    const offset = document.offsetAt(params.position);
    const scriptEdits = await embeddedJavaScript.getRenameEdits(
      document.uri, document.version, model.document, offset, params.newName
    );
    if (scriptEdits) return {
      changes: { [document.uri]: scriptEdits.map((range) => TextEdit.replace(toRange(document, range), params.newName)) }
    };
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(params.newName)) return null;
    const contextWord = wordAt(document.getText(), offset); const contextReference = model.getReferenceAt(offset); const controllerContext = contextFor(document.uri);
    const phpSources = contextWord && contextReference?.role === "variable-read" && !contextReference.resolvedSymbolId && controllerContext?.complete
      ? controllerContext.variableSources?.[contextWord.value] ?? [] : [];
    if (contextWord && phpSources.length) {
      if (Object.hasOwn(controllerContext!.variables, params.newName)) return null;
      const twigReferences = model.references.filter((reference) => reference.role === "variable-read" && reference.name === contextWord.value && !reference.resolvedSymbolId);
      if (!twigReferences.length) return null;
      const changes: Record<string, TextEdit[]> = { [document.uri]: twigReferences.map((reference) => TextEdit.replace(toRange(document, reference), params.newName)) };
      for (const source of phpSources) (changes[source.uri] ??= []).push(TextEdit.replace({ start: { line: source.line, character: source.character }, end: { line: source.line, character: source.character + contextWord.value.length } }, params.newName));
      return { changes };
    }
    const target = symbolAt(model, offset);
    await workspaceReady;
    const workspace = workspaceFor();
    const locations = await workspace.findReferencesAsync(document.uri, offset, true, () => cancellation.isCancellationRequested);
    if (cancellation.isCancellationRequested) return null;
    if (locations.length > 1) {
      const definition = workspace.getDefinition(document.uri, offset);
      const definitionModel = definition ? workspace.getDocument(definition.uri) ?? undefined : undefined;
      const definitionSymbol = definitionModel && definition ? definitionModel.getSymbolAt(definition.start) : null;
      if (definitionModel && definitionSymbol && definitionModel.getVisibleSymbolsAt(definitionSymbol.start).some((symbol) => symbol.name === params.newName && symbol.id !== definitionSymbol.id)) return null;
      const changes: Record<string, TextEdit[]> = {};
      for (const location of locations) {
        const targetDocument = documentForUri(location.uri, documents, indexedDocuments); if (!targetDocument) continue;
        (changes[location.uri] ??= []).push(TextEdit.replace(toRange(targetDocument, location), params.newName));
      }
      return { changes };
    }
    if (!target) return null;
    if (model.getVisibleSymbolsAt(target.start).some((symbol) => symbol.name === params.newName && symbol.id !== target.id)) return null;
    const edits = [target.nameRange, ...model.findReferences(target)].map((range) => TextEdit.replace(toRange(document, range), params.newName));
    return { changes: { [document.uri]: edits } };
  });
  const buildEmbeddedSemanticTokens = async (uri: string, requestedRange?: Range) => {
    const document = documents.get(uri);
    if (!document) return new SemanticTokensBuilder().build();
    const model = modelFor(document);
    if (!model) return new SemanticTokensBuilder().build();
    const originalRange = requestedRange ? {
      start: document.offsetAt(requestedRange.start), end: document.offsetAt(requestedRange.end)
    } : undefined;
    const tokens = await embeddedJavaScript.getSemanticTokens(document.uri, document.version, model.document, originalRange);
    const builder = new SemanticTokensBuilder();
    for (const token of tokens) {
      const start = document.positionAt(token.range.start);
      const end = document.positionAt(token.range.end);
      if (start.line !== end.line || end.character <= start.character) continue;
      builder.push(start.line, start.character, end.character - start.character, token.tokenType, token.tokenModifiers);
    }
    return builder.build();
  };
  connection.languages.semanticTokens.on((params) => buildEmbeddedSemanticTokens(params.textDocument.uri));
  connection.languages.semanticTokens.onRange((params) => buildEmbeddedSemanticTokens(params.textDocument.uri, params.range));
  connection.onCodeAction((params) => {
    if (params.context.only && !params.context.only.includes(CodeActionKind.QuickFix)) return [];
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];
    const model = modelFor(document);
    if (!model) return [];
    const diagnostics = params.context.diagnostics.flatMap((diagnostic) => {
      const code = typeof diagnostic.code === "string" ? diagnostic.code : undefined;
      if (!code || !diagnostic.source?.startsWith("TwigPlus")) return [];
      return [{
        code,
        message: diagnostic.message,
        range: { start: document.offsetAt(diagnostic.range.start), end: document.offsetAt(diagnostic.range.end) }
      }];
    });
    return getTwigStructuralQuickFixes(model.document, diagnostics).map((fix) => ({
      title: fix.title,
      kind: CodeActionKind.QuickFix,
      isPreferred: fix.preferred,
      diagnostics: params.context.diagnostics.filter((diagnostic) =>
        diagnostic.source?.startsWith("TwigPlus") && typeof diagnostic.code === "string" &&
        fix.diagnosticCodes.includes(diagnostic.code)),
      edit: {
        changes: {
          [document.uri]: fix.edits.map((edit) => TextEdit.replace(toRange(document, edit.range), edit.newText))
        }
      }
    }));
  });
  connection.onDocumentSymbol((params): DocumentSymbol[] => {
    const document = documents.get(params.textDocument.uri); if (!document) return [];
    const model = modelFor(document); if (!model) return [];
    return model.symbols.filter((symbol) => symbol.kind === "block" || symbol.kind === "macro" || (symbol.kind === "variable" && symbol.scopeId === "scope:document")).map((symbol) => DocumentSymbol.create(
      symbol.name, `Twig ${symbol.kind}`, symbol.kind === "macro" ? SymbolKind.Function : symbol.kind === "variable" ? SymbolKind.Variable : SymbolKind.Namespace,
      toRange(document, symbol), toRange(document, symbol.nameRange)
    ));
  });
  connection.onSelectionRanges((params) => {
    const document = documents.get(params.textDocument.uri); if (!document) return [];
    const model = modelFor(document); if (!model) return [];
    const syntax = model.document;
    return params.positions.map((position) => {
      const offset = document.offsetAt(position);
      const ranges = collectHybridSelectionRanges(syntax, offset);
      let parent: SelectionRange | undefined;
      for (let index = ranges.length - 1; index >= 0; index -= 1) parent = { range: toRange(document, ranges[index]), parent };
      return parent ?? { range: { start: position, end: position } };
    });
  });
  connection.onDocumentFormatting(async (params, cancellation) => {
    const document = documents.get(params.textDocument.uri); if (!document) return [];
    if (document.getText().length > MAX_DOCUMENT_LENGTH) return [];
    const requestId = `${process.pid}-${++formatRequestSequence}`;
    activeFormatRequests.get(document.uri)?.abort();
    const formatController = new AbortController();
    activeFormatRequests.set(document.uri, formatController);
    const started = performance.now();
    let finalStatus: "completed" | "failed" = "completed";
    let finalMessage: string | undefined;
    const progress = (stage: FormatterStage, status: "started" | "completed" | "failed", elapsedMs: number, message?: string) => {
      const event = { requestId, uri: document.uri, stage, elapsedMs, status, message };
      void connection.sendNotification("twigPlus/formatProgress", event);
      connection.console.info(`[format ${requestId}] ${stage} ${status} ${elapsedMs.toFixed(1)}ms${message ? `: ${message}` : ""}`);
    };
    progress("parse", "started", 0, "Validating document and embedded code");
    try {
    const syntaxModel = modelFor(document);
    const javascriptDiagnostics = syntaxModel
      ? await embeddedJavaScript.getDiagnostics(document.uri, document.version, syntaxModel.document)
      : [];
    if (javascriptDiagnostics.length > 0) {
      const first = javascriptDiagnostics[0];
      const position = document.positionAt(first.range.start);
      const message = `TwigPlus did not modify this document: embedded JavaScript syntax error at ${position.line + 1}:${position.character + 1}. ${first.message}`;
      void connection.sendNotification("window/showMessage", { type: 1, message });
      finalStatus = "failed";
      finalMessage = message;
      return new ResponseError(
        LSPErrorCodes.RequestFailed,
        message
      );
    }
    // The language client already synchronizes the TwigPlus configuration.
    // Formatting must never block on a client-initiated configuration roundtrip.
    const documentSettings = settingsFor(document.uri);
    if (documentSettings.format?.enable === false) return [];
    const formatter: FormatterOptions = {
      profile: documentSettings.format?.profile ?? "phpstorm", indentSize: documentSettings.format?.indentSize ?? params.options.tabSize,
      printWidth: documentSettings.format?.printWidth ?? 100, useTabs: documentSettings.format?.useTabs ?? !params.options.insertSpaces,
      twigTagSpacing: documentSettings.format?.twigTagSpacing ?? true, htmlAttributeWrap: documentSettings.format?.htmlAttributeWrap ?? "auto",
      preserveSingleLineBlocks: documentSettings.format?.preserveSingleLineBlocks ?? true,
      lineBreakAfterTwigControlTag: documentSettings.format?.lineBreakAfterTwigControlTag ?? true,
      ...options.formatter,
      isCancellationRequested: () => cancellation.isCancellationRequested || formatController.signal.aborted,
      onHybridFailure: (failure) => connection.console.warn(`[hybrid-failure] ${failure.query} ${failure.reason} ${document.uri}${failure.message ? `: ${failure.message}` : ""}`),
      onStage: (stage, elapsedMs) => progress(stage, "completed", elapsedMs)
    };
    const result = await formatTwigWithResult(document.getText(), formatter);
    if (!result.ok) {
      finalStatus = "failed";
      finalMessage = result.error.message;
      if (result.error.code === "cancelled") return [];
      throw new ResponseError(LSPErrorCodes.RequestFailed, `TwigPlus did not modify this document: ${result.error.message}`);
    }
    return result.text === document.getText() ? [] : [TextEdit.replace({ start: { line: 0, character: 0 }, end: document.positionAt(document.getText().length) }, result.text)];
    } finally {
      progress("complete", cancellation.isCancellationRequested || formatController.signal.aborted ? "failed" : finalStatus, performance.now() - started, finalMessage);
      if (activeFormatRequests.get(document.uri) === formatController) activeFormatRequests.delete(document.uri);
    }
  });
  connection.onDocumentRangeFormatting(async (params, cancellation) => {
    const document = documents.get(params.textDocument.uri); if (!document) return [];
    const config = settingsFor(document.uri).format ?? {};
    const result = await formatTwigRangeWithResult(document.getText(), {
      start: document.offsetAt(params.range.start), end: document.offsetAt(params.range.end)
    }, {
      profile: config.profile ?? "phpstorm", indentSize: config.indentSize ?? params.options.tabSize,
      printWidth: config.printWidth ?? 100, useTabs: config.useTabs ?? !params.options.insertSpaces,
      twigTagSpacing: config.twigTagSpacing ?? true, htmlAttributeWrap: config.htmlAttributeWrap ?? "auto",
      preserveSingleLineBlocks: config.preserveSingleLineBlocks ?? true,
      lineBreakAfterTwigControlTag: config.lineBreakAfterTwigControlTag ?? true,
      isCancellationRequested: () => cancellation.isCancellationRequested,
      onHybridFailure: (failure) => connection.console.warn(`[hybrid-failure] ${failure.query} ${failure.reason} ${document.uri}${failure.message ? `: ${failure.message}` : ""}`)
    });
    if (!result.ok) { connection.console.warn(`[range-format] ${result.error.code}: ${result.error.message}`); return []; }
    return result.text === document.getText().slice(result.range.start, result.range.end) ? [] : [TextEdit.replace(toRange(document, result.range), result.text)];
  });

  documents.listen(connection);
  connection.listen();
}

function symbolAt(model: DocumentModel, offset: number): SemanticSymbol | null {
  const direct = model.getSymbolAt(offset); if (direct) return direct;
  const reference = model.getReferenceAt(offset);
  return reference?.resolvedSymbolId ? model.symbols.find((symbol) => symbol.id === reference.resolvedSymbolId) ?? null : null;
}
function wordAt(source: string, offset: number): { value: string; start: number; end: number } | null {
  let start = offset; let end = offset;
  while (start > 0 && /[A-Za-z0-9_]/.test(source[start - 1])) start -= 1;
  while (end < source.length && /[A-Za-z0-9_]/.test(source[end])) end += 1;
  const value = source.slice(start, end); return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? { value, start, end } : null;
}
function signatureForSymbol(symbol: SemanticSymbol): string {
  if (symbol.kind !== "macro") return `${symbol.kind} ${symbol.name}`;
  return `${symbol.name}(${(symbol.parameters ?? []).join(", ")})`;
}
function callAt(source: string, offset: number): { name: string; start: number; activeParameter: number } | null {
  let depth = 0;
  for (let index = offset - 1; index >= 0; index -= 1) {
    if (source[index] === ")") depth += 1;
    else if (source[index] === "(") {
      if (depth > 0) { depth -= 1; continue; }
      const word = wordAt(source, index); if (!word || word.end !== index) return null;
      return { name: word.value, start: word.start, activeParameter: countTopLevelCommas(source.slice(index + 1, offset)) };
    }
  }
  return null;
}
function countTopLevelCommas(source: string): number { let depth = 0; let count = 0; for (const character of source) { if ("([{".includes(character)) depth += 1; else if (")]}".includes(character)) depth = Math.max(0, depth - 1); else if (character === "," && depth === 0) count += 1; } return count; }
function parametersFromSignature(signature: string): string[] { const match = signature.match(/\((.*)\)/); return match?.[1] ? match[1].split(",").map((item) => item.trim()) : []; }
function toRange(document: TextDocument, range: { start: number; end: number }): Range { return { start: document.positionAt(range.start), end: document.positionAt(range.end) }; }
function resolveRelativeTemplate(fromUri: string, reference: string): string | null {
  try { return new URL(reference, fromUri).toString(); } catch { return null; }
}

function workspaceRootFor(uri: string, folders: string[]): string | undefined {
  return folders.filter((folder) => uri === folder || uri.startsWith(`${folder.replace(/\/$/, "")}/`))
    .sort((a, b) => b.length - a.length)[0];
}

function workspacePathForUri(uri: string): string | undefined {
  try {
    if (uri.startsWith("file:")) return fileURLToPath(uri);
    if (uri.startsWith("vscode-remote:")) return decodeURIComponent(new URL(uri).pathname).replaceAll("\\", "/");
  } catch { /* Unsupported workspace URI. */ }
  return undefined;
}

function workspaceUriForPath(rootUri: string, rootPath: string, file: string): string {
  if (rootUri.startsWith("file:")) return pathToFileURL(file).toString();
  const suffix = path.relative(rootPath, file).split(path.sep).map(encodeURIComponent).join("/");
  return `${rootUri.replace(/\/?$/, "/")}${suffix}`;
}

function resolveWorkspaceTemplate(fromUri: string, reference: string, folders: string[], indexed: Map<string, string>, roots?: string[], namespaces: TemplateNamespaces = {}): string | null {
  if (!fromUri.startsWith("file:")) return resolveRelativeTemplate(fromUri, reference);
  const fromPath = fileURLToPath(fromUri);
  for (const folderUri of folders.filter((uri) => uri === workspaceRootFor(fromUri, folders) && uri.startsWith("file:"))) {
    const root = fileURLToPath(folderUri);
    if (!fromPath.startsWith(root + path.sep) && fromPath !== root) continue;
    const workspacePaths = [...indexed.keys()].filter((uri) => uri.startsWith("file:") && workspaceRootFor(uri, folders) === folderUri).map((uri) => path.relative(root, fileURLToPath(uri)).replaceAll(path.sep, "/")).filter((item) => !item.startsWith(".."));
    const current = path.relative(root, fromPath).replaceAll(path.sep, "/");
    const resolved = resolveTemplateWorkspacePath(workspacePaths, reference, current, roots?.length ? roots : DEFAULT_TEMPLATE_ROOTS, namespaces);
    return resolved ? pathToFileURL(path.join(root, resolved)).toString() : null;
  }
  return resolveRelativeTemplate(fromUri, reference);
}

const SYMFONY_TWIG_CONFIGS = ["config/packages/twig.yaml", "config/packages/twig.yml", "config/symfony/packages/twig.yaml", "config/symfony/packages/twig.yml"];
async function readSymfonyTemplateNamespaces(folders: string[]): Promise<Map<string, TemplateNamespaces>> {
  const byRoot = new Map<string, TemplateNamespaces>();
  for (const folderUri of folders.filter((item) => item.startsWith("file:"))) {
    const workspaceRoot = fileURLToPath(folderUri);
    const result: TemplateNamespaces = {};
    byRoot.set(folderUri, result);
    for (const relativeConfig of SYMFONY_TWIG_CONFIGS) {
      try {
        const configFile = path.join(workspaceRoot, relativeConfig);
        if ((await stat(configFile)).size > 256_000) continue;
        const source = await readFile(configFile, "utf8");
        for (const line of source.split(/\r?\n/)) {
          const match = line.match(/^\s*(['"]?)(%kernel\.project_dir%\/[^'"]+?)\1\s*:\s*(['"]?)([A-Za-z_][A-Za-z0-9_.-]*)\3\s*(?:#.*)?$/);
          if (!match) continue;
          const namespace = match[4];
          const relativeRoot = match[2].slice("%kernel.project_dir%/".length).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
          if (!relativeRoot || relativeRoot.split("/").includes("..")) continue;
          (result[namespace] ??= []).push(relativeRoot);
        }
      } catch { /* conventional Symfony Twig config is optional */ }
    }
  }
  for (const result of byRoot.values()) for (const [namespace, roots] of Object.entries(result)) result[namespace] = [...new Set(roots)];
  return byRoot;
}

async function readWorkspaceIndex(folders: string[], rootsFor?: (folderUri: string) => string[] | undefined): Promise<Map<string, string>> {
  const target = new Map<string, string>();
  const budget = { remaining: MAX_INDEXED_FILES };
  const files: string[] = [];
  for (const uri of folders.filter((item) => item.startsWith("file:"))) {
    const root = fileURLToPath(uri);
    const roots = rootsFor?.(uri);
    for (const directory of await resolveTemplateDirectories(root, roots?.length ? roots : DEFAULT_TEMPLATE_ROOTS)) {
      files.push(...await collectTwigFiles(directory, budget));
      if (budget.remaining <= 0) break;
    }
    if (budget.remaining <= 0) break;
  }
  await runWithConcurrency(files, 32, async (file) => {
    try {
      if ((await stat(file)).size <= MAX_INDEXED_FILE_BYTES) target.set(pathToFileURL(file).toString(), await readFile(file, "utf8"));
    } catch { /* file changed during indexing */ }
  });
  return target;
}

async function readProjectCompletionMetadata(folders: string[]): Promise<LoadedProjectMetadata> {
  const completions: ProjectCompletionEntry[] = [];
  const globals: string[] = [];
  const globalTypes: Record<string, string> = {};
  const types: LoadedProjectMetadata["types"] = {};
  const contexts: LoadedProjectMetadata["contexts"] = [];
  const catalogsByRoot: LoadedProjectMetadata["catalogsByRoot"] = new Map();
  let twigVersion: string | undefined;
  let symfonyVersion: string | undefined;
  const packages: string[] = [];
  const packageVersions: Record<string, string> = {};
  const references: LoadedProjectMetadata["references"] = { route: [], asset: [], translation: [], form: [], security: [], fragment: [], importmap: [] };
  const referenceCatalogsComplete = new Set<SymfonyReferenceKind>();
  const maxMetadataBytes = 5_000_000;
  const maxEntries = 10_000;
  for (const uri of folders.filter((item) => item.startsWith("file:"))) {
    try {
      const file = path.join(fileURLToPath(uri), ".twig-plus", "symfony-metadata.json");
      if ((await stat(file)).size > maxMetadataBytes) continue;
      const value = JSON.parse(await readFile(file, "utf8"));
      const workspaceRoot = fileURLToPath(uri);
      const folderTypes: LoadedProjectMetadata["types"] = {};
      if (typeof value?.projectRoot === "string" && path.resolve(value.projectRoot) !== path.resolve(workspaceRoot)) continue;
      const callables = { function: new Set<string>(), filter: new Set<string>(), test: new Set<string>() };
      catalogsByRoot.set(uri, { complete: value.environment?.catalogComplete === true, callables });
      const rawEntries = [
        ...(Array.isArray(value?.completions) ? value.completions : []),
        ...Object.values(isRecord(value?.symbols) ? value.symbols : {}).flatMap((entries) => Array.isArray(entries) ? entries : [])
      ];
      for (const entry of rawEntries.slice(0, maxEntries)) {
        if (!isRecord(entry) || !["tag", "filter", "function", "test"].includes(String(entry.kind)) || typeof entry.name !== "string") continue;
        if (entry.kind === "function" || entry.kind === "filter" || entry.kind === "test") callables[entry.kind].add(entry.name);
        completions.push({
          kind: entry.kind as ProjectCompletionEntry["kind"], name: entry.name,
          detail: typeof entry.detail === "string" ? entry.detail : undefined,
          signature: typeof entry.signature === "string" ? entry.signature : undefined,
          documentation: typeof entry.documentation === "string" ? entry.documentation : undefined
          , returnType: typeof entry.returnType === "string" ? entry.returnType : undefined
        });
      }
      const symbolGlobals = isRecord(value?.symbols) && Array.isArray(value.symbols.globals) ? value.symbols.globals : [];
      for (const entry of symbolGlobals.slice(0, maxEntries)) if (isRecord(entry) && typeof entry.name === "string") {
        globals.push(entry.name);
        if (typeof entry.type === "string") globalTypes[entry.name] = entry.type;
      }
      if (isRecord(value?.types)) for (const [typeName, rawType] of Object.entries(value.types).slice(0, maxEntries)) {
        if (!isRecord(rawType) || !Array.isArray(rawType.members)) continue;
        const loadedType = { name: typeof rawType.name === "string" ? rawType.name : typeName, members: rawType.members.slice(0, maxEntries).flatMap((member) => {
          if (!isRecord(member) || typeof member.name !== "string" || !["property", "method"].includes(String(member.kind))) return [];
          return [{ name: member.name, kind: member.kind as "property" | "method", type: typeof member.type === "string" ? member.type : undefined, signature: typeof member.signature === "string" ? member.signature : undefined, documentation: typeof member.documentation === "string" ? member.documentation : undefined }];
        }) };
        types[typeName] = loadedType;
        folderTypes[typeName] = loadedType;
      }
      if (Array.isArray(value?.contexts)) for (const entry of value.contexts.slice(0, maxEntries)) {
        if (!isRecord(entry) || typeof entry.template !== "string" || typeof entry.complete !== "boolean") continue;
        const variables: Record<string, string> = {};
        if (Array.isArray(entry.variables)) {
          for (const name of entry.variables.slice(0, maxEntries)) if (typeof name === "string") variables[name] = "mixed";
        } else if (isRecord(entry.variables)) {
          for (const [name, type] of Object.entries(entry.variables).slice(0, maxEntries)) if (typeof type === "string") variables[name] = type;
        }
        const sources: LoadedControllerContext["sources"] = [];
        if (Array.isArray(entry.sources)) for (const source of entry.sources.slice(0, maxEntries)) {
          if (!isRecord(source) || typeof source.controller !== "string" || typeof source.path !== "string") continue;
          try {
            const sourcePath = source.path.startsWith("file:") ? fileURLToPath(source.path) : path.resolve(workspaceRoot, source.path);
            const relative = path.relative(workspaceRoot, sourcePath);
            if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
            sources.push({ controller: source.controller, uri: pathToFileURL(sourcePath).toString(), line: typeof source.line === "number" && source.line >= 0 ? Math.floor(source.line) : 0, character: 0 });
          } catch { /* malformed context origins are ignored */ }
        }
        contexts.push({ projectRootUri: uri, template: entry.template, complete: entry.complete, variables, sources, types: folderTypes });
      }
      if (isRecord(value?.references)) {
        for (const [metadataKey, kind] of [
          ["routes", "route"], ["assets", "asset"], ["translations", "translation"], ["forms", "form"],
          ["security", "security"], ["fragments", "fragment"], ["importmaps", "importmap"]
        ] as const) {
          const entries = value.references[metadataKey];
          if (!Array.isArray(entries)) continue;
          for (const entry of entries.slice(0, maxEntries)) {
            if (typeof entry === "string") references[kind].push({ name: entry });
            else if (isRecord(entry) && typeof entry.name === "string") {
              let source: LoadedSymfonyReference["source"];
              if (isRecord(entry.source) && typeof entry.source.path === "string") {
                const sourcePath = path.resolve(workspaceRoot, entry.source.path);
                const relative = path.relative(workspaceRoot, sourcePath);
                if (!relative.startsWith("..") && !path.isAbsolute(relative)) source = {
                  uri: pathToFileURL(sourcePath).toString(),
                  line: typeof entry.source.line === "number" && entry.source.line >= 0 ? Math.floor(entry.source.line) : 0,
                  character: typeof entry.source.character === "number" && entry.source.character >= 0 ? Math.floor(entry.source.character) : 0
                };
              }
              references[kind].push({
                name: entry.name,
                detail: typeof entry.detail === "string" ? entry.detail : undefined,
                documentation: typeof entry.documentation === "string" ? entry.documentation : undefined,
                source
              });
            }
          }
        }
      }
      if (isRecord(value?.environment)) {
        if (typeof value.environment.twigVersion === "string" && /^3\.\d+(?:\.\d+)?/.test(value.environment.twigVersion)) twigVersion ??= value.environment.twigVersion;
        if (typeof value.environment.symfonyVersion === "string" && /^\d+\.\d+(?:\.\d+)?/.test(value.environment.symfonyVersion)) symfonyVersion ??= value.environment.symfonyVersion;
        if (Array.isArray(value.environment.packages)) packages.push(...value.environment.packages.filter((item: unknown): item is string => typeof item === "string").slice(0, maxEntries));
        if (isRecord(value.environment.packageVersions)) for (const [name, version] of Object.entries(value.environment.packageVersions).slice(0, maxEntries)) {
          if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(name) && typeof version === "string" && /^v?\d+\.\d+/.test(version)) packageVersions[name] = version.replace(/^v/, "");
        }
        if (Array.isArray(value.environment.referenceCatalogsComplete)) for (const kind of value.environment.referenceCatalogsComplete) {
          if (["route", "asset", "translation", "form", "security", "fragment", "importmap"].includes(String(kind))) referenceCatalogsComplete.add(kind as SymfonyReferenceKind);
        }
      }
    } catch { /* optional metadata never blocks generic Twig features */ }
    try {
      const workspaceRoot = fileURLToPath(uri);
      const twigDirectory = path.join(workspaceRoot, "src", "Twig");
      try {
        for (const entry of await readdir(twigDirectory, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".php")) continue;
          const file = path.join(twigDirectory, entry.name);
          if ((await stat(file)).size <= 256_000) globals.push(...parseTwigExtensionGlobals(await readFile(file, "utf8")));
        }
      } catch { /* conventional Twig extension directory is optional */ }
      for (const entry of await readStaticSymfonyReferences(workspaceRoot)) references[entry.kind].push({
        name: entry.name, detail: entry.detail,
        source: { uri: pathToFileURL(path.resolve(workspaceRoot, entry.source.path)).toString(), line: entry.source.line, character: entry.source.character }
      });
    } catch { /* bounded static indexes are optional */ }
  }
  for (const kind of Object.keys(references) as SymfonyReferenceKind[]) {
    references[kind] = references[kind].filter((entry, index, all) => all.findIndex((item) => item.name === entry.name) === index);
  }
  if (symfonyVersion && !packageVersions["symfony/twig-bridge"]) packageVersions["symfony/twig-bridge"] = symfonyVersion;
  return { completions, globals: [...new Set(globals)], globalTypes, types, contexts: mergeProjectContexts(contexts), catalogsByRoot, twigVersion, symfonyVersion, packages: [...new Set(packages)], packageVersions, references, referenceCatalogsComplete };
}

async function readComposerEnvironment(folders: string[]): Promise<ComposerEnvironment> {
  const result: ComposerEnvironment = { packages: [], packageVersions: {} };
  for (const uri of folders.filter((item) => item.startsWith("file:"))) {
    try {
      const file = path.join(fileURLToPath(uri), "composer.lock");
      if ((await stat(file)).size > 10_000_000) continue;
      const value = JSON.parse(await readFile(file, "utf8"));
      const packages = [...(Array.isArray(value?.packages) ? value.packages : []), ...(Array.isArray(value?.["packages-dev"]) ? value["packages-dev"] : [])];
      result.packages.push(...packages.filter(isRecord).map((entry) => entry.name).filter((name): name is string => typeof name === "string"));
      for (const entry of packages.filter(isRecord)) if (typeof entry.name === "string" && typeof entry.version === "string") result.packageVersions[entry.name] = entry.version.replace(/^v/, "");
      const twig = packages.find((entry) => isRecord(entry) && entry.name === "twig/twig");
      if (isRecord(twig) && typeof twig.version === "string") result.twigVersion ??= twig.version.replace(/^v/, "");
      const bridge = packages.find((entry) => isRecord(entry) && entry.name === "symfony/twig-bridge");
      if (isRecord(bridge) && typeof bridge.version === "string") result.symfonyVersion ??= bridge.version.replace(/^v/, "");
    } catch { /* composer metadata is optional */ }
  }
  result.packages = [...new Set(result.packages)];
  return result;
}
async function collectTwigFiles(directory: string, budget: { remaining: number }): Promise<string[]> {
  if (budget.remaining <= 0) return [];
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch { return []; }
  const files: string[] = [];
  for (const entry of entries) {
    if (budget.remaining <= 0) break;
    if (INDEX_EXCLUDED_DIRECTORIES.has(entry.name)) continue;
    const item = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectTwigFiles(item, budget));
    else if (entry.name.endsWith(".twig")) { files.push(item); budget.remaining -= 1; }
  }
  return files;
}
const INDEX_EXCLUDED_DIRECTORIES = new Set([".git", "node_modules", "vendor", "dist", "build", "coverage", "cache", ".cache", "var"]);
async function resolveTemplateDirectories(workspaceRoot: string, roots: string[]): Promise<string[]> {
  let directories = [workspaceRoot];
  const results: string[] = [];
  for (const rootPattern of roots) {
    directories = [workspaceRoot];
    for (const segment of rootPattern.replaceAll("\\", "/").split("/").filter(Boolean)) {
      const next: string[] = [];
      for (const directory of directories) {
        if (segment !== "*") { next.push(path.join(directory, segment)); continue; }
        try {
          for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isDirectory() && !INDEX_EXCLUDED_DIRECTORIES.has(entry.name)) next.push(path.join(directory, entry.name));
        } catch { /* missing optional root */ }
      }
      directories = next;
    }
    for (const directory of directories) {
      try { if ((await stat(directory)).isDirectory()) results.push(directory); } catch { /* missing optional root */ }
    }
  }
  return [...new Set(results)];
}
function isInTemplateRoots(file: string, folders: string[], roots?: string[]): boolean {
  const patterns = roots?.length ? roots : DEFAULT_TEMPLATE_ROOTS;
  for (const folder of folders.filter((item) => item.startsWith("file:"))) {
    const workspaceRoot = fileURLToPath(folder);
    const relative = path.relative(workspaceRoot, file).replaceAll(path.sep, "/");
    if (relative.startsWith("../") || path.isAbsolute(relative)) continue;
    const segments = relative.split("/");
    if (patterns.some((pattern) => pattern.replaceAll("\\", "/").split("/").filter(segment => segment && segment !== ".")
      .every((segment, index) => segment === "*" ? Boolean(segments[index]) : segments[index] === segment))) return true;
  }
  return false;
}
function documentForUri(uri: string, open: TextDocuments<TextDocument>, indexed: Map<string, string>): TextDocument | null {
  return open.get(uri) ?? (indexed.has(uri) ? TextDocument.create(uri, "twig", 0, indexed.get(uri)!) : null);
}
function updateOpenDocumentIndex(document: TextDocument, indexed: Map<string, string>): void {
  if (document.getText().length <= MAX_DOCUMENT_LENGTH) indexed.set(document.uri, document.getText());
  else indexed.delete(document.uri);
}
function formatError(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null; }
function normalizeSettings(value: TwigPlusSettings): TwigPlusSettings { return value; }
async function runWithConcurrency<T>(items: T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const item = items[next++]; await run(item); }
  }));
}
function getWorkspaceContext(uri: string, folders: string[], indexed: Map<string, string>): { paths: string[]; current?: string } {
  if (!uri.startsWith("file:")) return { paths: [] };
  const file = fileURLToPath(uri);
  for (const folderUri of folders.filter((item) => item === workspaceRootFor(uri, folders) && item.startsWith("file:"))) {
    const root = fileURLToPath(folderUri);
    if (!file.startsWith(root + path.sep) && file !== root) continue;
    return {
      paths: [...indexed.keys()].filter((item) => item.startsWith("file:") && workspaceRootFor(item, folders) === folderUri).map((item) => path.relative(root, fileURLToPath(item)).replaceAll(path.sep, "/")).filter((item) => !item.startsWith("..")),
      current: path.relative(root, file).replaceAll(path.sep, "/")
    };
  }
  return { paths: [] };
}

if (require.main === module) startLanguageServer();
