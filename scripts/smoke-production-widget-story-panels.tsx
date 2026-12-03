#!/usr/bin/env tsx
import { pathToFileURL } from 'node:url';
import { runRetirementCli } from './smoke-production-widget-dist-preflight.mjs';

// The local widget contract fixtures still exercise these two helpers.
const defineGlobalValue = (key: keyof typeof globalThis, value: unknown) => {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value,
    writable: true,
  });
};

export const installDomGlobals = (domWindow: Window) => {
  defineGlobalValue('window', domWindow);
  defineGlobalValue('document', domWindow.document);
  defineGlobalValue('navigator', domWindow.navigator);
  defineGlobalValue('HTMLElement', domWindow.HTMLElement);
  defineGlobalValue('HTMLImageElement', domWindow.HTMLImageElement);
  defineGlobalValue('MutationObserver', domWindow.MutationObserver);
  defineGlobalValue('getComputedStyle', domWindow.getComputedStyle);
};

export const readWidgetToolResult = (message: unknown) => {
  const record = message && typeof message === 'object' ? message as Record<string, unknown> : undefined;
  const error = record?.error && typeof record.error === 'object'
    ? record.error as Record<string, unknown>
    : undefined;
  if (error) {
    throw new Error(`story_panels returned MCP error: ${String(error.message ?? 'missing message')}`);
  }
  const result = record?.result && typeof record.result === 'object'
    ? record.result as Record<string, unknown>
    : undefined;
  const structured = result?.structuredContent && typeof result.structuredContent === 'object'
    ? result.structuredContent as Record<string, unknown>
    : {};
  if (!result) {
    throw new Error('story_panels returned a missing MCP tool result.');
  }
  if (result.isError === true) {
    throw new Error(
      `story_panels returned MCP tool error; error=${String(structured.error ?? 'missing')}; fallbackReason=${
        String(structured.fallbackReason ?? 'missing')
      }; correlationId=${String(structured.correlationId ?? 'missing')}`,
    );
  }
  return result;
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await runRetirementCli();
