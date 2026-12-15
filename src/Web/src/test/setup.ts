import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';

// Warehouse fixtures represent a developer who explicitly opted into the seeded workspace.
beforeEach(() => vi.stubEnv('VITE_DEMO_AUTO_LOGIN', 'true'));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
}
