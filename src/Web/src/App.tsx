import { beginSignIn, completeSignIn } from './oidc';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Activity,
  BookOpen,
  Box,
  Boxes,
  CalendarDays,
  ChevronRight,
  ChevronsUpDown,
  ClipboardList,
  LayoutDashboard,
  Menu,
  PackageOpen,
  RefreshCw,
  ShoppingBag,
  Truck,
  Warehouse,
  X
} from 'lucide-react';
import { api, type ArchitectureSnapshot, type AuthSession, type DemoPersona } from './api';
import Catalog from './Catalog';
import Fulfillment from './Fulfillment';
import { Inventory, Purchasing } from './Inventory';
import System from './System';
import { ActionForm, field, Modal, Notice, words, type Page, type ScreenProps } from './ui';
import { useWorkspace } from './workspace';

const sessionKey = 'modular_monolith_auth_session_v1';
const signedOutKey = 'modular_monolith_signed_out';
const pages = [
  { page: 'overview', label: 'Overview', icon: LayoutDashboard, permission: '' },
  { page: 'inventory', label: 'Inventory', icon: Boxes, permission: '' },
  {
    page: 'purchasing',
    label: 'Purchase orders',
    icon: PackageOpen,
    permission: 'inventory:modify'
  },
  { page: 'orders', label: 'Sales orders', icon: ShoppingBag, permission: 'orders:read' },
  { page: 'shipments', label: 'Shipments', icon: Truck, permission: 'shipments:read' },
  { page: 'catalog', label: 'Product catalog', icon: BookOpen, permission: '' },
  { page: 'system', label: 'System diagnostics', icon: Activity, permission: 'system:read' }
] as const;

function readSession(): AuthSession | null {
  try {
    const session: AuthSession = JSON.parse(localStorage.getItem(sessionKey) || 'null');
    return session?.accessToken &&
      Array.isArray(session.permissions) &&
      Array.isArray(session.roles)
      ? session
      : null;
  } catch {
    return null;
  }
}

const subscribe = (change: () => void) => {
  window.addEventListener('hashchange', change);
  return () => window.removeEventListener('hashchange', change);
};
const routeSnapshot = () => location.hash.slice(1);

function Workspace({
  session,
  account,
  seeded,
  route
}: {
  session: AuthSession | null;
  account: () => void;
  seeded: boolean;
  route: string;
}) {
  const [mobileNav, setMobileNav] = useState(false);
  const [notice, setNotice] = useState('');
  const followup = useRef<number>(undefined);
  const can = (permission: string) => Boolean(session?.permissions.includes(permission));
  const visible = pages.filter((p) => !p.permission || can(p.permission));
  const [requested, filter = ''] = route.split('/');
  const page = visible.find((p) => p.page === requested) ?? pages[0];
  const { data, refresh, loading, error, hasSnapshot } = useWorkspace(session, page.page);
  const refreshCurrentView = useRef(refresh);
  useEffect(() => {
    refreshCurrentView.current = refresh;
  }, [refresh]);
  useEffect(() => () => window.clearTimeout(followup.current), [page.page]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  function done(message: string) {
    setNotice(message);
    void refreshCurrentView.current();
    window.clearTimeout(followup.current);
    followup.current = window.setTimeout(() => void refreshCurrentView.current(), 650);
  }
  const props: ScreenProps = { data, token: session?.accessToken ?? '', can, filter, done };
  const views: Record<Page, React.ReactNode> = {
    overview: <Inventory key="overview" {...props} overview />,
    inventory: <Inventory key={route} {...props} />,
    purchasing: <Purchasing key={route} {...props} />,
    orders: <Fulfillment key={route} shipping={false} {...props} />,
    shipments: <Fulfillment key={route} shipping {...props} />,
    catalog: <Catalog {...props} />,
    system: <System {...props} seeded={seeded} />
  };
  function navItem(p: (typeof pages)[number]) {
    const Icon = p.icon;
    return (
      <a
        href={'#' + p.page}
        key={p.page}
        aria-current={page.page === p.page ? 'page' : undefined}
        onClick={() => setMobileNav(false)}
      >
        <Icon size={18} />
        <span>{p.label}</span>
      </a>
    );
  }
  return (
    <div className="shell">
      <a
        className="skip"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Skip to content
      </a>
      {mobileNav && (
        <button className="scrim" aria-label="Close menu" onClick={() => setMobileNav(false)} />
      )}
      <aside className={'rail ' + (mobileNav ? 'expanded' : '')}>
        <div className="brand">
          <span className="brand-icon">
            <Box strokeWidth={2.2} size={24} />
          </span>
          <span className="brand-name">Modular Monolith</span>
          <button
            className="mobile-only icon-button"
            aria-label="Close navigation"
            onClick={() => setMobileNav(false)}
          >
            <X />
          </button>
        </div>
        <div className="workspace-id">
          <span>
            <Warehouse size={20} />
          </span>
          <div>
            <strong>Warehouse</strong>
            <small>Operations workspace</small>
          </div>
        </div>
        <nav aria-label="Workspace">
          <h2>Operations</h2>
          {visible.filter((p) => p.page !== 'system').map(navItem)}
        </nav>
        <div className="rail-bottom">
          {can('system:read') && <nav aria-label="Administration">{navItem(pages[6])}</nav>}
          <button className="account" onClick={account}>
            <span className="avatar">
              {session ? session.firstName.slice(0, 1) + session.lastName.slice(0, 1) : 'G'}
            </span>
            <span>
              <strong>{session ? session.firstName + ' ' + session.lastName : 'Guest'}</strong>
              <small>{session ? words(session.roles.join(', ')) : 'Sign in'}</small>
            </span>
            <ChevronsUpDown size={15} />
          </button>
        </div>
      </aside>
      <div className="canvas">
        <header className="topbar">
          <button
            className="mobile-only icon-button"
            aria-label="Open navigation"
            onClick={() => setMobileNav(true)}
          >
            <Menu size={21} />
          </button>
          <span className="breadcrumb">
            <Warehouse size={15} />
            <span>Workspace</span>
            <ChevronRight size={13} />
            <b>{page.label}</b>
          </span>
          <span className="today">
            <CalendarDays size={15} />
            {new Date().toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
              year: 'numeric'
            })}
          </span>
          <button
            className="icon-button refresh"
            aria-label="Refresh workspace"
            disabled={loading}
            onClick={() => void refresh()}
          >
            <RefreshCw size={16} />
          </button>
        </header>
        <main id="main" tabIndex={-1}>
          {error && (
            <div className="load-error" role="alert">
              {error} {hasSnapshot && 'Showing the last loaded data.'}
              <button onClick={() => void refresh()}>Retry</button>
            </div>
          )}
          {!hasSnapshot && !error && (
            <div className="loading" role="status">
              <ClipboardList size={21} />
              Loading workspace…
            </div>
          )}
          {hasSnapshot && views[page.page]}
        </main>
      </div>
      {notice && <Notice message={notice} dismiss={() => setNotice('')} />}
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(readSession);
  const [personas, setPersonas] = useState<DemoPersona[]>([]);
  const [architecture, setArchitecture] = useState<ArchitectureSnapshot | null>(null);
  const [account, setAccount] = useState(false);
  const [booting, setBooting] = useState(true);
  const [signInError, setSignInError] = useState('');
  const external = architecture?.authentication?.mode.toLowerCase() === 'oidc';
  const route = useSyncExternalStore(subscribe, routeSnapshot);
  function signIn(next: AuthSession) {
    localStorage.setItem(sessionKey, JSON.stringify(next));
    localStorage.removeItem(signedOutKey);
    setSession(next);
    setAccount(false);
  }
  useEffect(() => {
    let active = true;
    async function bootstrap() {
      const [people, arch] = await Promise.all([
        api.getDemoPersonas().catch(() => []),
        api.getArchitecture().catch(() => null)
      ]);
      if (!active) return;
      const mode = arch?.authentication?.mode.toLowerCase();
      setPersonas(mode === 'oidc' ? [] : people);
      setArchitecture(arch);
      const query = new URLSearchParams(window.location.search);
      if (mode === 'oidc' && query.has('state') && (query.has('code') || query.has('error'))) {
        const callback = window.location.href;
        window.history.replaceState(null, '', window.location.pathname + window.location.hash);
        try {
          if (!arch?.authentication?.oidcAuthority) throw new Error('Missing identity provider authority.');
          const token = await completeSignIn(arch.authentication.oidcAuthority, callback);
          const next = await api.sessionFromAccessToken(token);
          if (active) signIn(next);
        } catch (error) {
          if (active) {
            setSignInError(error instanceof Error ? error.message : 'Sign-in failed.');
            setAccount(true);
          }
        }
      } else if (
        import.meta.env.DEV && import.meta.env.VITE_DEMO_AUTO_LOGIN === 'true' &&
        mode === 'localjwt' && !readSession() && !localStorage.getItem(signedOutKey) && people.length
      ) {
        const first = people[0];
        const next = await api.login(first.email, first.password).catch(() => null);
        if (active && next) signIn(next);
      }
      if (active) setBooting(false);
    }
    void bootstrap();
    return () => {
      active = false;
    };
  }, []);
  return (
    <>
      {booting ? (
        <div className="loading">
          <Box size={21} />
          Opening workspace…
        </div>
      ) : (
        <Workspace
          key={session?.accessToken ?? 'guest'}
          session={session}
          account={() => setAccount(true)}
          seeded={personas.length > 0}
          route={route}
        />
      )}
      {account && (
        <Modal title="Workspace account" close={() => setAccount(false)}>
          <div className="detail">
            {signInError && <p role="alert">{signInError}</p>}
            {session && (
              <div className="account-current">
                <div>
                  <strong>
                    {session.firstName} {session.lastName}
                  </strong>
                  <small>{session.email}</small>
                </div>
                <button
                  className="secondary"
                  onClick={() => {
                    localStorage.removeItem(sessionKey);
                    localStorage.setItem(signedOutKey, '1');
                    setSession(null);
                    setAccount(false);
                  }}
                >
                  Sign out
                </button>
              </div>
            )}
            <ActionForm
              submit="Sign in"
              done={() => setAccount(false)}
              save={async (f) => {
                setSignInError('');
                if (external) {
                  const authority = architecture?.authentication?.oidcAuthority;
                  if (!authority) throw new Error('Missing identity provider authority.');
                  await beginSignIn(authority);
                } else {
                  signIn(await api.login(field(f, 'email'), String(f.get('password'))));
                }
                return '';
              }}
            >
              {!external && <>
              <label>
                Email
                <input type="email" name="email" autoComplete="username" required />
              </label>
              <label>
                Password
                <input type="password" name="password" autoComplete="current-password" required />
              </label>
              </>}
            </ActionForm>
            {personas.length > 0 && (
              <details>
                <summary>Sample accounts</summary>
                <ActionForm
                  submit="Switch account"
                  done={() => setAccount(false)}
                  save={async (f) => {
                    const p = personas.find((persona) => persona.email === field(f, 'persona'))!;
                    signIn(await api.login(p.email, p.password));
                    return '';
                  }}
                >
                  <label>
                    Account
                    <select name="persona">
                      {personas.map((p) => (
                        <option value={p.email} key={p.email}>
                          {p.label} · {p.firstName} {p.lastName}
                        </option>
                      ))}
                    </select>
                  </label>
                </ActionForm>
              </details>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
