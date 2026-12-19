import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BREAKPOINTS,
  isMobileViewportWidth,
  getInitialSidebarOpen
} from '../src/utils/responsiveLayout.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function collectCssFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectCssFiles(full));
    } else if (entry.name.endsWith('.css')) {
      results.push(full);
    }
  }
  return results;
}

describe('Phase 6.7 — Responsive Breakpoints & Mobile Sidebar State', () => {
  it('classifies mobile vs tablet/desktop viewports accurately across all target widths', () => {
    assert.equal(BREAKPOINTS.TABLET, 768);
    assert.equal(isMobileViewportWidth(360), true);
    assert.equal(isMobileViewportWidth(390), true);
    assert.equal(isMobileViewportWidth(767), true);
    assert.equal(isMobileViewportWidth(768), false);
    assert.equal(isMobileViewportWidth(1024), false);
    assert.equal(isMobileViewportWidth(1280), false);

    // Mobile starts with sidebar drawer closed; tablet/desktop starts open
    assert.equal(getInitialSidebarOpen(360), false);
    assert.equal(getInitialSidebarOpen(390), false);
    assert.equal(getInitialSidebarOpen(768), true);
    assert.equal(getInitialSidebarOpen(1280), true);
  });

  it('implements accessible mobile drawer behavior (backdrop, Escape, scroll lock, close on select) in Sidebar & Header', () => {
    const sidebarSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'Sidebar.jsx'), 'utf8');
    const headerSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'Header.jsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(projectRoot, 'src', 'App.jsx'), 'utf8');

    assert.ok(sidebarSrc.includes('id="app-sidebar-drawer"'), 'Sidebar must expose id for aria-controls');
    assert.ok(sidebarSrc.includes('data-sidebar-backdrop="true"'), 'Mobile sidebar must render backdrop');
    assert.ok(sidebarSrc.includes("e.key === 'Escape'"), 'Mobile sidebar must close on Escape');
    assert.ok(sidebarSrc.includes("document.body.style.overflow = 'hidden'"), 'Mobile sidebar must lock body scroll');
    assert.ok(sidebarSrc.includes('closeIfMobile()'), 'Conversation selection / New Chat must close mobile drawer');

    assert.ok(headerSrc.includes('aria-expanded={Boolean(isSidebarOpen)}'), 'Menu button must expose aria-expanded');
    assert.ok(headerSrc.includes('aria-controls="app-sidebar-drawer"'), 'Menu button must expose aria-controls');

    assert.ok(appSrc.includes('isMobile={isMobileViewport}'), 'App must pass responsive isMobile state to Sidebar');
    assert.ok(appSrc.includes('matchMedia'), 'App must listen for viewport breakpoint changes');
  });

  it('consolidates shared responsive modal, overflow, and touch-target rules and covers every component CSS file', () => {
    const appCss = fs.readFileSync(path.join(projectRoot, 'src', 'App.css'), 'utf8');
    const responsiveCss = fs.readFileSync(path.join(projectRoot, 'src', 'styles', 'responsive.css'), 'utf8');

    assert.ok(appCss.includes("@import './styles/responsive.css';"), 'App.css must import consolidated responsive.css');
    assert.ok(responsiveCss.includes('overflow-x: hidden'), 'Must prevent unintended horizontal page scrolling');
    assert.ok(responsiveCss.includes('[role="dialog"][aria-modal="true"]'), 'Must contain all shared modals within viewport');
    assert.ok(responsiveCss.includes('min-height: 44px') && responsiveCss.includes('min-width: 44px'), 'Must enforce ~44px touch targets on mobile/coarse pointers');

    // Verify every component stylesheet under src/components/ has responsive @media rules
    const componentCssFiles = collectCssFiles(path.join(projectRoot, 'src', 'components'));
    assert.ok(componentCssFiles.length >= 15, 'Expected component stylesheets');
    const missingMedia = componentCssFiles
      .filter((file) => !fs.readFileSync(file, 'utf8').includes('@media'))
      .map((file) => path.relative(projectRoot, file));

    assert.deepEqual(missingMedia, [], 'Every component CSS file must include responsive @media breakpoints');
  });
});
