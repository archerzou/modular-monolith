import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Box,
  Check,
  ChevronRight,
  CircuitBoard,
  Cpu,
  Layers3,
  Network,
  PackageSearch,
  Search,
  X
} from 'lucide-react';
import type { WorkspaceData } from './workspace';

export type Page =
  'overview' | 'inventory' | 'purchasing' | 'orders' | 'shipments' | 'catalog' | 'system';
export type Route = { page: Page; filter: string };
export interface ScreenProps {
  data: WorkspaceData;
  token: string;
  can: (permission: string) => boolean;
  done: (message: string) => void;
  filter: string;
}

export const number = (value: number) => value.toLocaleString();
export const money = (amount: number, currency: string) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
export const date = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
export const words = (value: string) => value.replace(/([a-z])([A-Z])/g, '$1 $2');
export const poNumber = (id: string) => 'PO-' + id.slice(0, 8).toUpperCase();
export const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
export const matches = (query: string, ...values: string[]) =>
  values.join(' ').toLowerCase().includes(query.toLowerCase().trim());

export function Badge({ status }: { status: string }) {
  const tones: Record<string, string> = {
    Active: 'green',
    Received: 'green',
    Delivered: 'green',
    Confirmed: 'green',
    'In stock': 'green',
    Healthy: 'green',
    Open: 'blue',
    Shipped: 'blue',
    Packed: 'blue',
    Dispatched: 'blue',
    Picking: 'amber',
    Pending: 'amber',
    PendingStock: 'amber',
    PartiallyReceived: 'amber',
    'Low stock': 'amber',
    StockRejected: 'red',
    'Out of stock': 'red'
  };
  return (
    <span className={'badge ' + (tones[status] || 'neutral')}>
      <i />
      {words(status)}
    </span>
  );
}

export function ProductMark({ sku }: { sku: string }) {
  const Icon = /GPU|NPU/i.test(sku)
    ? Cpu
    : /SRV|RACK/i.test(sku)
      ? Layers3
      : /SW-|NET|OPT/i.test(sku)
        ? Network
        : /EDG/i.test(sku)
          ? CircuitBoard
          : Box;
  return (
    <span className="product-mark">
      <Icon size={18} strokeWidth={1.6} />
    </span>
  );
}

export function Title({
  title,
  description,
  children
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {children}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="empty">
      <PackageSearch size={25} strokeWidth={1.5} />
      <span>{children}</span>
    </div>
  );
}

export function SearchBox({
  value,
  change,
  label
}: {
  value: string;
  change: (s: string) => void;
  label: string;
}) {
  return (
    <label className="search">
      <Search size={16} />
      <input
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  );
}

export function Filter({
  label,
  value,
  change,
  options
}: {
  label: string;
  value: string;
  change: (s: string) => void;
  options: string[];
}) {
  return (
    <select aria-label={label} value={value} onChange={(e) => change(e.target.value)}>
      <option value="">{label}</option>
      {options.map((s) => (
        <option key={s} value={s}>
          {words(s)}
        </option>
      ))}
    </select>
  );
}

export function RowLink({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button className="row-link" onClick={onClick}>
      {children}
      <ChevronRight size={14} />
    </button>
  );
}

export function Modal({
  title,
  close,
  children
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => {
      el.close();
    };
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={close} className="modal">
      <div className="modal-heading">
        <h2>{title}</h2>
        <button className="icon-button" aria-label="Close dialog" onClick={close}>
          <X size={18} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function ActionForm({
  children,
  submit,
  save,
  done,
  danger
}: {
  children?: ReactNode;
  submit: string;
  save: (data: FormData) => Promise<string>;
  done: (s: string) => void;
  danger?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <form
      className="action-form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        const values = new FormData(event.currentTarget);
        setBusy(true);
        setError('');
        try {
          done(await save(values));
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : 'Could not save changes.');
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset disabled={busy}>{children}</fieldset>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="form-footer">
        <button disabled={busy} className={danger ? 'danger-button' : 'primary'}>
          {busy ? 'Saving…' : submit}
        </button>
      </div>
    </form>
  );
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function Notice({ message, dismiss }: { message: string; dismiss: () => void }) {
  return (
    <div role="status" className="notice">
      <Check size={17} />
      {message}
      <button aria-label="Dismiss notification" onClick={dismiss}>
        <X size={15} />
      </button>
    </div>
  );
}
