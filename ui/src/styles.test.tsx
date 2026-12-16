/**
 * Cascade checks for the shipped stylesheets. jsdom resolves selector
 * specificity and source order in getComputedStyle, so these load the real
 * base.css + components.css (in index.css order) and assert what a browser
 * would compute. jsdom doesn't evaluate media queries, so the phone checks
 * lift the `max-width: 768px` rules into their own sheet to stand in for a
 * phone viewport.
 */
/// <reference types="vite/client" />
import baseCss from '../styles/base.css?raw';
import componentsCss from '../styles/components.css?raw';
import favicon from '../assets/favicon.svg?raw';
import packageJson from '../package.json';
// @ts-expect-error -- plain CommonJS config, no types
import tailwindPreset from '../tailwind-preset.cjs';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppNav } from './components/AppNav';
import { Drawer, type DrawerSide } from './components/Drawer';
import { enhanceDrawers } from './components/drawer-dom';
import { SegmentedControl } from './components/SegmentedControl';
import { ToastProvider, useToast } from './components/Toast';
import { PasswordInput } from './components/Input';
import { ResendCodeButton } from './auth/components/ResendCodeButton';
import { useEffect } from 'react';

const PACKAGE_CSS = `${baseCss}\n${componentsCss}`;
// What Tailwind v3's preflight does to fields; it loads after our stylesheet.
const PREFLIGHT_CSS = 'button, input, optgroup, select, textarea { font-size: 100%; }';
const SIDES: DrawerSide[] = ['left', 'right', 'top', 'bottom'];

function addSheet(css: string): HTMLStyleElement {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  return style;
}

/**
 * Rewrite every loaded sheet with the phone breakpoint's rules unwrapped in
 * place, so they apply with their real source order and specificity.
 */
function emulatePhone() {
  let unwrapped = 0;
  for (const style of Array.from(document.head.querySelectorAll('style'))) {
    const sheet = style.sheet as CSSStyleSheet;
    const text = Array.from(sheet.cssRules)
      .map((rule) => {
        if (rule instanceof CSSMediaRule && rule.conditionText.replace(/\s+/g, '') === '(max-width:768px)') {
          unwrapped++;
          return Array.from(rule.cssRules).map((inner) => inner.cssText).join('\n');
        }
        return rule.cssText;
      })
      .join('\n');
    style.textContent = text;
  }
  expect(unwrapped).toBeGreaterThan(0);
}

const zIndex = (el: Element | null) => Number(getComputedStyle(el as Element).zIndex);

beforeEach(() => {
  addSheet(PACKAGE_CSS);
});

afterEach(() => {
  cleanup();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  document.body.removeAttribute('style');
});

describe('drawer stacking', () => {
  it.each(SIDES)('keeps an open modal %s drawer above its scrim', (side) => {
    render(
      <Drawer side={side} tabLabel="Filters" modal defaultOpen>
        Panel
      </Drawer>
    );
    const scrim = document.querySelector('.drawer-scrim');
    const drawer = document.querySelector('.drawer');
    expect(scrim).not.toBeNull();
    expect(zIndex(drawer)).toBeGreaterThan(zIndex(scrim));
  });

  it('keeps a plain drawer below a modal drawer\'s scrim', () => {
    render(
      <>
        <Drawer side="left" tabLabel="Help">Help</Drawer>
        <Drawer side="right" tabLabel="Filters" modal defaultOpen>Filters</Drawer>
      </>
    );
    const [plain] = Array.from(document.querySelectorAll('.drawer:not(.drawer-modal)'));
    expect(zIndex(plain ?? null)).toBeLessThan(zIndex(document.querySelector('.drawer-scrim')));
  });

  it.each(SIDES)('keeps an enhanced data-modal %s drawer above its scrim', (side) => {
    document.body.innerHTML = `
      <div class="drawer" data-side="${side}" data-state="closed" data-modal>
        <button class="drawer-tab" aria-expanded="false" aria-controls="p">Filters</button>
        <div class="drawer-panel" id="p" role="dialog" aria-label="Filters" tabindex="-1"></div>
      </div>`;
    const [controller] = enhanceDrawers();
    controller?.open();
    expect(zIndex(document.querySelector('.drawer'))).toBeGreaterThan(
      zIndex(document.querySelector('.drawer-scrim'))
    );
    controller?.destroy();
  });
});

describe('page overflow', () => {
  it('leaves html and body unclipped so sticky works and wide content stays reachable', () => {
    for (const el of [document.documentElement, document.body]) {
      const style = getComputedStyle(el);
      expect(style.overflowX).not.toBe('hidden');
      expect(style.overflowX).not.toBe('clip');
      expect(style.overflowY).not.toBe('hidden');
    }
  });
});

describe('heading scale under Tailwind preflight', () => {
  const HEADINGS = ['h1', 'h2', 'h3', 'h4'];
  const PREFLIGHT_HEADINGS = 'h1, h2, h3, h4, h5, h6 { font-size: inherit; font-weight: inherit; }';
  const weights = () =>
    HEADINGS.map((tag) => getComputedStyle(document.querySelector(tag) as Element).fontWeight);

  /** The CSS the preset's plugins add to Tailwind's base layer, after preflight. */
  function presetBaseCss(): string {
    let css = '';
    const addBase = (rules: Record<string, Record<string, string>>) => {
      for (const [selector, declarations] of Object.entries(rules)) {
        const body = Object.entries(declarations)
          .map(([prop, value]) => `${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${value};`)
          .join(' ');
        css += `${selector} { ${body} }\n`;
      }
    };
    for (const plugin of tailwindPreset.plugins) plugin({ addBase });
    return css;
  }

  it('repeats the base.css scale exactly', () => {
    // Compared as text: jsdom drops clamp() values.
    const declarations = (css: string) =>
      HEADINGS.map((tag) => new RegExp(`^${tag} \\{ (font-size: .+; font-weight: \\d+;) \\}$`, 'm').exec(css)?.[1]);
    expect(declarations(baseCss.replace(/\r/g, ''))).not.toContain(undefined);
    expect(declarations(presetBaseCss())).toEqual(declarations(baseCss.replace(/\r/g, '')));
  });

  it('restores the headings preflight reset', () => {
    document.body.innerHTML = HEADINGS.map((tag) => `<${tag}>Title</${tag}>`).join('');
    const shipped = weights();
    addSheet(PREFLIGHT_HEADINGS);
    expect(weights()).not.toEqual(shipped);
    addSheet(presetBaseCss());
    expect(weights()).toEqual(shipped);
  });

  it('still loses to a utility class and to a later heading rule of the app', () => {
    document.body.innerHTML = '<h1 class="text-sm">Title</h1><h2>Title</h2>';
    addSheet('.text-sm { font-size: 14px; }');
    addSheet(presetBaseCss());
    addSheet('h2 { font-size: 20px; }');
    expect(getComputedStyle(document.querySelector('h1') as Element).fontSize).toBe('14px');
    expect(getComputedStyle(document.querySelector('h2') as Element).fontSize).toBe('20px');
  });
});

describe('app nav actions', () => {
  it('are pushed to the end of the top bar without nav items, but not in the side rail', () => {
    const { container, rerender } = render(<AppNav appName="RSC" authState="anonymous" />);
    expect(container.querySelector('.app-nav-links')).toBeNull();
    const actions = () => getComputedStyle(container.querySelector('.app-nav-actions') as Element);
    expect(actions().marginLeft).toBe('auto');

    // jsdom skips media queries, so lift the rail's desktop rules out of theirs.
    const desktop = Array.from((document.head.querySelector('style')!.sheet as CSSStyleSheet).cssRules).filter(
      (rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText.includes('min-width: 641px')
    );
    addSheet(desktop.flatMap((rule) => Array.from(rule.cssRules).map((inner) => inner.cssText)).join('\n'));
    rerender(<AppNav appName="RSC" layout="side" />);
    expect(actions().marginLeft).toMatch(/^0(px)?$/);
  });
});

describe('toast offset', () => {
  it('reads --toast-offset-bottom, defaulting to 1rem', () => {
    expect(componentsCss).toMatch(
      /\.toast-viewport \{[^}]*bottom: calc\(var\(--toast-offset-bottom, 1rem\) \+ env\(safe-area-inset-bottom\)\)/
    );
  });
});

describe('published files', () => {
  it('ships the consumer guide', () => {
    expect(packageJson.files).toContain('AGENTS.md');
  });

  it('exports the favicon and the cloud mark from shipped paths', () => {
    expect(packageJson.exports['./favicon.svg']).toBe('./assets/favicon.svg');
    expect(packageJson.exports['./cloud-logo.svg']).toBe('./assets/cloud-logo.svg');
    expect(packageJson.files).toContain('assets');
    const svg = new DOMParser().parseFromString(favicon, 'image/svg+xml').documentElement;
    expect(svg.tagName).toBe('svg');
    expect(svg.getAttribute('viewBox')).toBe('0 0 32 32');
  });
});

describe('phone sizing (max-width: 768px)', () => {
  function Toaster() {
    const { toast } = useToast();
    useEffect(() => toast('Saved'), [toast]);
    return null;
  }

  it('gives .input fields 16px text and a 44px target', () => {
    document.body.innerHTML = `
      <div style="font-size: 12px">
        <input class="input" type="email">
        <input class="input">
        <textarea class="input"></textarea>
        <select class="input"></select>
      </div>`;
    addSheet(PREFLIGHT_CSS);
    emulatePhone();
    for (const field of Array.from(document.querySelectorAll('.input'))) {
      const style = getComputedStyle(field);
      expect(style.fontSize).toBe('16px');
      expect(style.minHeight).toBe('44px');
    }
  });

  it('keeps bare fields at 16px after a later preflight reset', () => {
    document.body.innerHTML = `
      <div style="font-size: 12px">
        <input><input type="search"><input type="date"><textarea></textarea><select></select>
      </div>`;
    addSheet(PREFLIGHT_CSS);
    emulatePhone();
    for (const field of Array.from(document.querySelectorAll('input, textarea, select'))) {
      expect(getComputedStyle(field).fontSize).toBe('16px');
    }
  });

  it('gives segmented control options a 44px target', () => {
    render(
      <SegmentedControl
        aria-label="Range"
        value="week"
        onChange={() => {}}
        options={[
          { value: 'week', label: 'Week' },
          { value: 'month', label: 'Month' }
        ]}
      />
    );
    emulatePhone();
    for (const option of Array.from(document.querySelectorAll('.segmented-control-option'))) {
      expect(getComputedStyle(option).minHeight).toBe('44px');
    }
  });

  it('gives the toast dismiss button a 44px target with no inline override', async () => {
    await act(async () => {
      render(
        <ToastProvider>
          <Toaster />
        </ToastProvider>
      );
    });
    emulatePhone();
    const dismiss = document.querySelector('[aria-label="Dismiss notification"]') as HTMLElement;
    expect(dismiss).not.toBeNull();
    expect(dismiss.getAttribute('style')).toBeNull();
    const style = getComputedStyle(dismiss);
    expect(style.minHeight).toBe('44px');
    expect(style.minWidth).toBe('44px');
  });

  it('gives the password Show/Hide toggle a 44px target inside the field', () => {
    render(<PasswordInput label="Password" />);
    emulatePhone();
    const toggle = document.querySelector('[aria-label="Show password"]') as HTMLElement;
    expect(toggle.getAttribute('style')).toBeNull();
    const style = getComputedStyle(toggle);
    expect(style.minHeight).toBe('44px');
    expect(style.minWidth).toBe('44px');
    expect(style.position).toBe('absolute');
    // The field reserves more room than the toggle takes, so text never runs under it.
    const input = document.querySelector('.password-field > .input') as HTMLElement;
    expect(input.getAttribute('style')).toBeNull();
    expect(getComputedStyle(input).paddingRight).toBe('3.25rem');
  });

  it('gives the Resend code button a 44px target with no inline override', () => {
    render(<ResendCodeButton email="a@example.com" onResend={async () => {}} />);
    emulatePhone();
    const button = document.querySelector('.auth-text-button') as HTMLElement;
    expect(button.getAttribute('style')).toBeNull();
    expect(getComputedStyle(button).minHeight).toBe('44px');
  });
});
