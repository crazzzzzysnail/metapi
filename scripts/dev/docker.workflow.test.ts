import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function listServerSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) return listServerSourceFiles(entryPath);
    if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) return [];
    return [entryPath];
  });
}

function collectRequiredScriptRoots(): string[] {
  const roots = new Set<string>();
  const importPattern = /(?:from\s+|import\s*\()\s*['"]([^'"]*scripts\/[^'"]+)['"]/g;
  for (const filePath of listServerSourceFiles(resolve(process.cwd(), 'src/server'))) {
    const source = readFileSync(filePath, 'utf8');
    for (const match of source.matchAll(importPattern)) {
      const normalized = match[1].replace(/\\/g, '/');
      const markerIndex = normalized.lastIndexOf('scripts/');
      if (markerIndex < 0) continue;
      const root = normalized.slice(markerIndex + 'scripts/'.length).split('/')[0];
      if (root) roots.add(root);
    }
  }
  return [...roots].sort();
}

describe('docker and release workflows', () => {
  it('uses Node 22 and publishes amd64, arm64 and armv7 images', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'docker/Dockerfile'), 'utf8');
    const ghcrWorkflow = readFileSync(resolve(process.cwd(), '.github/workflows/publish-ghcr.yml'), 'utf8');

    expect(dockerfile).toContain('FROM node:22-bookworm-slim AS builder');
    expect(dockerfile).toContain('FROM node:22-bookworm-slim');
    expect(ghcrWorkflow).toContain('linux/arm/v7');
  });

  it('does not install cluster tooling in the server image', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'docker/Dockerfile'), 'utf8');
    expect(dockerfile).not.toMatch(/KUBECTL_VERSION|HELM_VERSION|dl\.k8s\.io|get\.helm\.sh/i);
    expect(dockerfile).toContain('npm prune --omit=dev');
  });

  it('derives image names from the configured Docker Hub secret', () => {
    const ciWorkflow = readFileSync(resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const releaseWorkflow = readFileSync(resolve(process.cwd(), '.github/workflows/release.yml'), 'utf8');
    expect(ciWorkflow).toContain('DOCKERHUB_IMAGE: ${{ secrets.DOCKERHUB_USERNAME }}/metapi');
    expect(releaseWorkflow).toContain('DOCKERHUB_IMAGE: ${{ secrets.DOCKERHUB_USERNAME }}/metapi');
    expect(releaseWorkflow).not.toContain('1467078763/metapi');
  });

  it('publishes a manual GHCR workflow with the GitHub Container Registry target', () => {
    const ghcrWorkflow = readFileSync(resolve(process.cwd(), '.github/workflows/publish-ghcr.yml'), 'utf8');

    expect(ghcrWorkflow).toContain('workflow_dispatch:');
    expect(ghcrWorkflow).toContain('packages: write');
    expect(ghcrWorkflow).toContain('registry: ghcr.io');
    expect(ghcrWorkflow).toContain('ghcr.io/${{ github.repository }}');
    expect(ghcrWorkflow).toContain('file: docker/Dockerfile');
    expect(ghcrWorkflow).toContain('tag="${GHCR_IMAGE}:${{ inputs.tag }}"');
    expect(ghcrWorkflow).not.toContain('DOCKERHUB_IMAGE');
    expect(ghcrWorkflow).not.toContain('DOCKERHUB_USERNAME');
  });

  it('uses an armv7-capable node base image in the Dockerfile', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'docker/Dockerfile'), 'utf8');

    expect(dockerfile).toContain('FROM node:22-bookworm-slim AS builder');
    expect(dockerfile).toContain('FROM node:22-bookworm-slim');
  });

  it('avoids buildkit-only frontend syntax so managed docker builders can parse it reliably', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'docker/Dockerfile'), 'utf8');

    expect(dockerfile).not.toContain('# syntax=docker/dockerfile:');
    expect(dockerfile).not.toContain('RUN --mount=type=cache');
  });

  it('keeps server docker builds isolated from desktop packaging dependencies', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'docker/Dockerfile'), 'utf8');

    expect(dockerfile).toContain('npm ci --ignore-scripts --no-audit --no-fund');
    expect(dockerfile).toContain('npm rebuild esbuild sharp better-sqlite3 --no-audit --no-fund');
    expect(dockerfile).not.toContain('npm ci --no-audit --no-fund');
    expect(dockerfile).toContain('RUN npm run build:web && npm run build:server');
    expect(dockerfile).toContain('npm prune --omit=dev --no-audit --no-fund');
  });

  it('copies every shared script directory imported by server code into the runtime image', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'docker/Dockerfile'), 'utf8');
    const scriptRoots = collectRequiredScriptRoots();

    expect(scriptRoots).toContain('runtime');
    for (const root of scriptRoots) {
      expect(dockerfile).toContain(`COPY --from=builder /app/scripts/${root} ./scripts/${root}`);
    }
  });
});
