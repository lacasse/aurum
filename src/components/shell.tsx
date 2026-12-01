"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { useEffect, useState } from "react";
import {
  ArrowLeftRight,
  BookOpen,
  CalendarRange,
  HandCoins,
  Landmark,
  LayoutDashboard,
  Palette,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Moon,
  Receipt,
  Settings,
  ReceiptText,
  Sun,
  Target,
  Trash2,
  TrendingUp,
  X,
  LogOut,
} from "lucide-react";
import { Button, Modal, buttonClass } from "./ui";
import { useFinance } from "@/lib/store";
import { leaveDemo } from "@/lib/demo";
import { useMounted } from "@/lib/hooks";
import { SHOW_UNRELEASED } from "@/lib/unreleased";
import { GoalWatcher } from "./goals";
import { cn } from "./ui";

/*
 * Ordered by how the money is read rather than how it is entered: the summary
 * first, then the three questions it raises — what came in, what went out,
 * what it bought — and then the ledger those are all derived from. The
 * transaction list is the raw material, so it sits under the pages that
 * interpret it rather than above them.
 *
 * Import and the guide sit at the foot, below the pages that answer something:
 * one is a thing you do a few times a month, the other a thing you read once.
 * Settings is not a page about the money at all, so it sits in the footer with
 * the theme and signing out.
 */
const NAV = [
  { href: "/", label: "Overview", icon: LayoutDashboard },
  { href: "/income", label: "Income", icon: HandCoins },
  { href: "/expenses", label: "Expenses", icon: ReceiptText },
  { href: "/investments", label: "Investments", icon: TrendingUp },
  { href: "/transactions", label: "Transactions", icon: ArrowLeftRight },
  { href: "/accounts", label: "Accounts", icon: Landmark },
  { href: "/year", label: "Year", icon: CalendarRange },
  { href: "/goals", label: "Goals", icon: Target },
  { href: "/tax", label: "Tax", icon: Receipt, unreleased: true },
  { href: "/guide", label: "Guide", icon: BookOpen, unreleased: true },
  /* Temporary: the colour-picking bench. Delete this line with the page. */
  { href: "/colours", label: "Colours", icon: Palette, unreleased: true },
] as const;

const VISIBLE_NAV = NAV.filter((item) => SHOW_UNRELEASED || !("unreleased" in item));

/**
 * The whole lockup, drawn rather than loaded.
 *
 * As one SVG it stays sharp at any size and costs no request.
 *
 * The disc keeps the logo's gradient exactly: gold at the top left through to
 * the brand violet at the bottom right, which is where the app's two colours
 * come from.
 */

function AurumLogo() {
  return (
    <svg
      viewBox="0 0 208 58"
      /*
       * Visible, not clipped: the wordmark is live text in whatever font the
       * page loaded, and a fallback face with wider glyphs would otherwise be
       * cut off at the edge of the box rather than simply overhanging it.
       */
      overflow="visible"
      /*
       * The logo's own cream on the dark card, where it measures 12.0:1 and
       * looks exactly like the artwork. On the light card that same cream is
       * 1.5:1 against the cream ground — a watermark rather than a name — so
       * there the wordmark takes the theme's ink. The mark never changes.
       *
       * Drawn at full width whatever the rail is doing. Collapsed, the rail
       * simply clips the wordmark off after the disc, so opening it wipes the
       * name into view rather than swapping one drawing for another — and the
       * disc, never redrawn, cannot move.
       */
      className="h-auto w-[10.5rem] shrink-0 text-ink dark:text-[#e2caba]"
      role="img"
      aria-label="Aurum · Personal Finance"
    >
      <defs>
        <linearGradient id="aurum-mark" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f6cb6e" />
          <stop offset="0.34" stopColor="#e3aec4" />
          <stop offset="0.66" stopColor="#a877e2" />
          <stop offset="1" stopColor="#7c30e6" />
        </linearGradient>
      </defs>
      <circle cx="26" cy="29" r="24" fill="url(#aurum-mark)" />
      <text
        x="62"
        y="31"
        fill="currentColor"
        fontSize="30"
      >
        Aurum
      </text>
      <text
        x="62"
        y="50"
        fill="currentColor"
        fillOpacity="0.78"
        fontSize="14"
      >
        Personal Finance
      </text>
    </svg>
  );
}

function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const mounted = useMounted();
  if (!mounted) {
    return <Button variant="ghost" size="icon" aria-label="Toggle theme" />;
  }
  const dark = resolvedTheme === "dark";
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label="Toggle theme"
      onClick={() => setTheme(dark ? "light" : "dark")}
    >
      {dark ? <Sun size={16} /> : <Moon size={16} />}
    </Button>
  );
}

/**
 * Offers a one-time cleanup of the sample data the app seeds on first deploy.
 * It disappears for good once that data is gone — there is nothing left to
 * delete, and the server will not seed it again.
 */
/**
 * Says when a newer release has been published than the one running.
 *
 * Asked once on load and then every few hours while the page stays open; the
 * server caches GitHub's answer, so a tab left open all week costs nothing.
 * Only an administrator gets an answer — the route refuses everyone else, and
 * a refusal shows nothing. Dismissing hides that one version: the next
 * release raises the banner again.
 */
function UpdateBanner() {
  const demo = useFinance((s) => s.demo);
  const [update, setUpdate] = useState<{ current: string; latest: string; url: string } | null>(
    null,
  );
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => {
    if (demo) return;
    let live = true;
    const check = async () => {
      try {
        const res = await fetch("/api/version", { cache: "no-store" });
        if (!res.ok) return;
        const body = await res.json();
        if (live && body.updateAvailable) {
          setDismissed(readDismissed());
          setUpdate({ current: body.current, latest: body.latest, url: body.url });
        }
      } catch {
        /* offline or GitHub unreachable: say nothing rather than something wrong */
      }
    };
    check();
    const timer = setInterval(check, UPDATE_CHECK_EVERY_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [demo]);

  if (demo || !update || dismissed === update.latest) return null;

  const dismiss = () => {
    setDismissed(update.latest);
    try {
      localStorage.setItem(UPDATE_DISMISSED_KEY, update.latest);
    } catch {
      /* storage unavailable: hidden until the page is reloaded */
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-brand/30 bg-brand/10 px-4 py-2 text-xs sm:px-6 lg:px-8">
      <p className="min-w-0 flex-1 text-ink-dim">
        <span className="font-semibold text-brand">Update available</span> · Version{" "}
        {update.latest} has been released. This installation runs {update.current}.
      </p>
      <div className="flex items-center gap-2">
        <a
          href={update.url}
          target="_blank"
          rel="noreferrer"
          className={buttonClass({ size: "sm", variant: "secondary" })}
        >
          What&apos;s new
        </a>
        <Button size="sm" variant="ghost" aria-label="Dismiss" onClick={dismiss}>
          <X size={14} />
        </Button>
      </div>
    </div>
  );
}

const UPDATE_CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const UPDATE_DISMISSED_KEY = "aurum.update.dismissed";

function readDismissed(): string | null {
  try {
    return localStorage.getItem(UPDATE_DISMISSED_KEY);
  } catch {
    return null;
  }
}

/**
 * Says, on every page, that this is the demo.
 *
 * The figures are invented but plausible, which is exactly what makes them
 * dangerous to mistake for a real record — so the demo is never shown without
 * this, and the way out is always in reach.
 */
function DemoBanner() {
  const router = useRouter();
  const demo = useFinance((s) => s.demo);
  const resetDemo = useFinance((s) => s.resetDemo);
  const [confirming, setConfirming] = useState(false);
  if (!demo) return null;

  const signIn = () => {
    leaveDemo();
    router.push("/login");
  };

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-brand/30 bg-brand/10 px-4 py-2 text-xs sm:px-6 lg:px-8">
      <p className="min-w-0 flex-1 text-ink-dim">
        <span className="font-semibold text-brand">Demo</span> · Invented data. Your
        changes are saved in this browser only, and never sent anywhere.
      </p>
      <div className="flex items-center gap-2">
        {confirming ? (
          <>
            <span className="text-ink-faint">Discard your changes?</span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                resetDemo();
                setConfirming(false);
              }}
            >
              Reset
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
              Keep
            </Button>
          </>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
            Reset demo
          </Button>
        )}
        <Button size="sm" variant="secondary" onClick={signIn}>
          Sign in
        </Button>
      </div>
    </div>
  );
}

function DeleteDemo() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const demoPresent = useFinance((s) => s.demoPresent);
  const deleteDemo = useFinance((s) => s.deleteDemo);

  if (!demoPresent) return null;

  const close = () => {
    setOpen(false);
    setError("");
  };

  const run = async () => {
    setBusy(true);
    setError("");
    try {
      await deleteDemo();
      setOpen(false);
    } catch {
      setError("Could not delete the demo data. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex h-7 w-full items-center gap-2.5 rounded-lg px-3 text-xs font-medium text-ink-faint transition-colors hover:bg-elevated hover:text-ink-dim"
      >
        <Trash2 size={14} className="shrink-0" />
        <span className="nav-label whitespace-nowrap">Delete demo data</span>
      </button>
      <Modal open={open} onClose={close} title="Delete demo data">
        <p className="text-sm text-ink-dim">
          This permanently removes the sample accounts, transactions, holdings
          and budgets that came with the app. Anything you have added yourself
          is kept, as is your category list. This cannot be undone.
        </p>
        {error ? <p className="mt-3 text-sm text-negative">{error}</p> : null}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={run} disabled={busy}>
            {busy ? "Deleting…" : "Delete demo data"}
          </Button>
        </div>
      </Modal>
    </>
  );
}

/**
 * The collapsed/expanded state, and the one way to change it.
 *
 * The width itself is the stylesheet's, keyed off `data-nav` on <html> so it
 * is settled before the first paint; this only flips the attribute and writes
 * the preference down. Reading it back on load is the inline script in the
 * root layout.
 */
const navListeners = new Set<() => void>();

function useNavCollapsed(): [boolean, () => void] {
  /*
   * Collapsed is the default, so this starts true and the effect corrects it
   * for anyone who has expanded the rail. The value only decides which icon
   * and label a button shows — the rail's width is already right, drawn from
   * the attribute the inline script set.
   *
   * There are two of these buttons and they must agree, so each subscribes to
   * the other: the attribute on <html> is the state, and this is how a change
   * to it is heard.
   */
  const [collapsed, setCollapsed] = useState(true);

  useEffect(() => {
    const read = () =>
      setCollapsed(document.documentElement.dataset.nav !== "expanded");
    read();
    navListeners.add(read);
    return () => {
      navListeners.delete(read);
    };
  }, []);

  const toggle = () => {
    const next = !collapsed;
    document.documentElement.dataset.nav = next ? "collapsed" : "expanded";
    try {
      window.localStorage.setItem("aurum.nav", next ? "collapsed" : "expanded");
    } catch {
      /* Storage blocked: still switched, just not remembered. */
    }
    navListeners.forEach((fn) => fn());
  };

  return [collapsed, toggle];
}

/** The toggle, at the foot of the rail beside Sign out. */
function CollapseToggle() {
  const mounted = useMounted();
  const [collapsed, toggle] = useNavCollapsed();
  const label = collapsed ? "Expand menu" : "Collapse menu";
  return (
    <button
      onClick={toggle}
      title={label}
      aria-label={label}
      aria-pressed={mounted ? collapsed : undefined}
      className="flex h-7 w-full items-center gap-2.5 rounded-lg px-3 text-xs font-medium text-ink-faint transition-colors hover:bg-elevated hover:text-ink-dim"
    >
      {collapsed ? (
        <PanelLeftOpen size={14} className="shrink-0" />
      ) : (
        <PanelLeftClose size={14} className="shrink-0" />
      )}
      <span className="nav-label whitespace-nowrap">{label}</span>
    </button>
  );
}

function SidebarContent({
  onNavigate,
  collapsible,
}: {
  onNavigate?: () => void;
  /* The drawer is never collapsed, so the mark belongs to the desktop rail
     alone. */
  collapsible?: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();

  const demo = useFinance((s) => s.demo);

  const logout = async () => {
    if (demo) {
      // Nothing to sign out of. What the demo saved stays for the next visit.
      leaveDemo();
      router.push("/login");
      return;
    }
    await fetch("/api/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  };

  return (
    <div className="flex h-full flex-col">
      <Link
        href="/"
        onClick={onNavigate}
        className="nav-brand flex h-[3.25rem] shrink-0 items-center"
      >
        <AurumLogo />
      </Link>

      <nav className="mt-6 min-h-0 flex-1 space-y-1 overflow-y-auto">
        {VISIBLE_NAV.map(({ href, label, icon: Icon }) => {
          const active = pathname === href;
          return (
            <Link
              key={href}
              href={href}
              onClick={onNavigate}
              title={label}
              className={cn(
                "flex h-8 items-center gap-2.5 rounded-lg px-3 text-sm font-medium transition-colors",
                active
                  ? "bg-brand/10 text-brand"
                  : "text-ink-dim hover:bg-elevated hover:text-ink",
              )}
            >
              <Icon size={16} className="shrink-0" />
              <span className="nav-label whitespace-nowrap">{label}</span>
            </Link>
          );
        })}
      </nav>

      <div className="shrink-0 space-y-1 border-t border-line pt-3">
        <div className="flex items-center justify-between px-1 pb-1">
          <span className="nav-label whitespace-nowrap pl-2 text-[0.6875rem] uppercase tracking-wider text-ink-faint">
            Theme
          </span>
          <ThemeToggle />
        </div>
        <Link
          href="/settings"
          onClick={onNavigate}
          title="Settings"
          className={cn(
            "flex h-7 w-full items-center gap-2.5 rounded-lg px-3 text-xs font-medium transition-colors",
            pathname === "/settings"
              ? "bg-brand/10 text-brand"
              : "text-ink-faint hover:bg-elevated hover:text-ink-dim",
          )}
        >
          <Settings size={14} className="shrink-0" />
          <span className="nav-label whitespace-nowrap">Settings</span>
        </Link>
        <DeleteDemo />
        <button
          onClick={logout}
          className="flex h-7 w-full items-center gap-2.5 rounded-lg px-3 text-xs font-medium text-ink-faint transition-colors hover:bg-elevated hover:text-ink-dim"
        >
          <LogOut size={14} className="shrink-0" />
          <span className="nav-label whitespace-nowrap">{demo ? "Exit demo" : "Sign out"}</span>
        </button>
        {collapsible ? <CollapseToggle /> : null}
      </div>
    </div>
  );
}

export function Shell({
  title,
  subtitle,
  action,
  hero,
  children,
}: {
  title: string;
  subtitle?: React.ReactNode;
  action?: React.ReactNode;
  /**
   * Drawn edge to edge between the header and the page, outside the column
   * the content keeps to. The Overview's net worth band is the one use.
   */
  hero?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);
  return (
    <div className="min-h-dvh lg:flex">
      {/* Desktop sidebar */}
      <aside className="nav-rail fixed inset-y-0 left-0 z-30 hidden overflow-hidden border-r border-line bg-surface p-3 lg:block">
        <SidebarContent collapsible />
      </aside>

      {/* Mobile drawer */}
      {mobileOpen ? (
        <div
          className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm lg:hidden"
          onMouseDown={(e) => e.target === e.currentTarget && setMobileOpen(false)}
        >
          <div className="animate-fade-up h-full w-64 border-r border-line bg-surface p-4">
            <SidebarContent onNavigate={() => setMobileOpen(false)} />
          </div>
        </div>
      ) : null}

      <div className="nav-content flex min-w-0 flex-1 flex-col">
        {/*
          * Scrolls away with the page. It was pinned to the top, which kept a
          * title and two buttons over every screen of content below it — a
          * band of the window spent restating where you already are.
          */}
        <DemoBanner />
        <UpdateBanner />
        {hero ? (
          /*
           * A page with a hero has no header: the band is the top of the page.
           * The title stays for screen readers, and the menu button for phones,
           * laid over the band.
           */
          <div className="relative">
            <h1 className="sr-only">{title}</h1>
            <Button
              variant="ghost"
              size="icon"
              className="absolute left-4 top-4 z-20 text-hero-dim hover:bg-hero-ink/10 hover:text-hero-ink sm:left-6 lg:hidden"
              aria-label="Open menu"
              onClick={() => setMobileOpen(true)}
            >
              <Menu size={18} />
            </Button>
            {hero}
          </div>
        ) : (
          <header className="border-b border-line bg-background">
            <div className="flex items-center gap-3 px-4 py-4 sm:px-6 lg:px-8">
              <Button
                variant="ghost"
                size="icon"
                className="lg:hidden"
                aria-label="Open menu"
                onClick={() => setMobileOpen(true)}
              >
                <Menu size={18} />
              </Button>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-lg font-semibold tracking-tight">
                  {title}
                </h1>
                {subtitle ? (
                  <p className="truncate text-xs text-ink-faint">{subtitle}</p>
                ) : null}
              </div>
              {action}
            </div>
          </header>
        )}
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {children}
        </main>
        <footer className="px-6 pb-6 pt-2 text-center text-[0.6875rem] text-ink-faint">
          Aurum · data stored in PostgreSQL via Docker · not financial advice
        </footer>
      </div>

      {/* Celebrates a goal the moment the record shows it met, on any page. */}
      <GoalWatcher />

      {/* Close button floating for mobile drawer */}
      {mobileOpen ? (
        <button
          aria-label="Close menu"
          className="fixed right-4 top-4 z-50 rounded-full bg-surface p-2 shadow lg:hidden"
          onClick={() => setMobileOpen(false)}
        >
          <X size={16} />
        </button>
      ) : null}
    </div>
  );
}
