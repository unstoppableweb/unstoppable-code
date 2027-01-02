import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/languages/features/json/json.worker?worker';
import cssWorker from 'monaco-editor/languages/features/css/css.worker?worker';
import htmlWorker from 'monaco-editor/languages/features/html/html.worker?worker';
import tsWorker from 'monaco-editor/languages/features/typescript/ts.worker?worker';
import { registerMathLanguages } from './monaco-math-languages';

let configured = false;

function configureStandaloneTypeScript(): void {
  const diagnosticsOptions: monaco.typescript.DiagnosticsOptions = {
    noSemanticValidation: true,
    noSyntaxValidation: false,
    noSuggestionDiagnostics: true,
  };
  const modeConfiguration: monaco.typescript.ModeConfiguration = {
    completionItems: false,
    hovers: false,
    documentSymbols: false,
    definitions: false,
    references: false,
    documentHighlights: false,
    rename: false,
    diagnostics: true,
    documentRangeFormattingEdits: false,
    signatureHelp: false,
    onTypeFormattingEdits: false,
    codeActions: false,
    inlayHints: false,
  };

  monaco.typescript.typescriptDefaults.setDiagnosticsOptions(
    diagnosticsOptions,
  );
  monaco.typescript.javascriptDefaults.setDiagnosticsOptions(
    diagnosticsOptions,
  );
  monaco.typescript.typescriptDefaults.setModeConfiguration(modeConfiguration);
  monaco.typescript.javascriptDefaults.setModeConfiguration(modeConfiguration);
}

function configureStandaloneJson(): void {
  const diagnosticsOptions: monaco.json.DiagnosticsOptions = {
    validate: true,
    schemas: [],
    enableSchemaRequest: false,
    schemaValidation: 'ignore',
    schemaRequest: 'ignore',
  };
  const modeConfiguration: monaco.json.ModeConfiguration = {
    documentFormattingEdits: false,
    documentRangeFormattingEdits: false,
    completionItems: false,
    hovers: false,
    documentSymbols: false,
    tokens: true,
    colors: false,
    foldingRanges: false,
    diagnostics: true,
    selectionRanges: false,
  };

  monaco.json.jsonDefaults.setDiagnosticsOptions(diagnosticsOptions);
  monaco.json.jsonDefaults.setModeConfiguration(modeConfiguration);
}

function configureStandaloneCss(): void {
  const options: monaco.css.Options = { validate: false };
  const modeConfiguration: monaco.css.ModeConfiguration = {
    completionItems: false,
    hovers: false,
    documentSymbols: false,
    definitions: false,
    references: false,
    documentHighlights: false,
    rename: false,
    colors: false,
    foldingRanges: false,
    diagnostics: false,
    selectionRanges: false,
    documentFormattingEdits: false,
    documentRangeFormattingEdits: false,
  };
  const defaults: monaco.css.LanguageServiceDefaults[] = [
    monaco.css.cssDefaults,
    monaco.css.scssDefaults,
    monaco.css.lessDefaults,
  ];

  for (const languageDefaults of defaults) {
    languageDefaults.setOptions(options);
    languageDefaults.setModeConfiguration(modeConfiguration);
  }
}

function configureStandaloneHtml(): void {
  const modeConfiguration: monaco.html.ModeConfiguration = {
    completionItems: false,
    hovers: false,
    documentSymbols: false,
    links: false,
    documentHighlights: false,
    rename: false,
    colors: false,
    foldingRanges: false,
    diagnostics: false,
    selectionRanges: false,
    documentFormattingEdits: false,
    documentRangeFormattingEdits: false,
  };
  const defaults: monaco.html.LanguageServiceDefaults[] = [
    monaco.html.htmlDefaults,
    monaco.html.handlebarDefaults,
    monaco.html.razorDefaults,
  ];

  for (const languageDefaults of defaults) {
    languageDefaults.setModeConfiguration(modeConfiguration);
  }
}

function configureStandaloneLanguageServices(): void {
  configureStandaloneTypeScript();
  configureStandaloneJson();
  configureStandaloneCss();
  configureStandaloneHtml();
}

export function configureMonaco(): void {
  if (configured) return;
  configured = true;

  const monacoEnvironment = {
    getWorker(_workerId: string, label: string): Worker {
      switch (label) {
        case 'json':
          return new jsonWorker();
        case 'css':
        case 'scss':
        case 'less':
          return new cssWorker();
        case 'html':
        case 'handlebars':
        case 'razor':
          return new htmlWorker();
        case 'typescript':
        case 'javascript':
          return new tsWorker();
        default:
          return new editorWorker();
      }
    },
  };

  globalThis.MonacoEnvironment = monacoEnvironment;

  loader.config({ monaco });
  configureStandaloneLanguageServices();
  registerMathLanguages(monaco);
}
