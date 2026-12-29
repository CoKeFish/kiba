/**
 * HTML views simples server-rendered. Inline CSS — sin frameworks.
 */

/** Escapa texto para interpolar de forma segura en HTML (anti-XSS). */
function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!),
  );
}

/** El panel: ahí viven recuperar contraseña, Privacidad y Términos. */
const DASHBOARD_URL = (process.env.PUBLIC_DASHBOARD_URL || 'http://localhost:3020').replace(/\/+$/, '');

/* ── Páginas internas del gateway (inicio y panel de prueba) — tema oscuro del rebrand ── */

const css = `
  @import url("https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&family=JetBrains+Mono:wght@400;500&display=swap");
  * { box-sizing: border-box; }
  body {
    background: #111111; color: #ffffff; color-scheme: dark;
    font-family: "Poppins", -apple-system, system-ui, sans-serif;
    margin: 0; padding: 0; -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 480px; margin: 60px auto; padding: 0 24px; }
  .wrap-wide { max-width: 720px; margin: 60px auto; padding: 0 24px; }
  h1, h2 { font-family: "Space Grotesk", system-ui, sans-serif; font-weight: 700; }
  h1 { font-size: 40px; line-height: 1.05; letter-spacing: -0.04em; margin: 0 0 8px; }
  h1 span { color: #8ec8e0; }
  h2 { font-size: 22px; letter-spacing: -0.03em; margin: 32px 0 16px; }
  p.muted { color: rgba(255, 255, 255, 0.74); margin: 0 0 24px; }
  .panel {
    background: rgba(255, 255, 255, 0.12); border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 20px;
    box-shadow: 0 8px 25px rgba(0, 0, 0, 0.22);
    padding: 24px; margin-bottom: 16px;
  }
  label { display: block; font-size: 14px; color: rgba(255, 255, 255, 0.8); margin-bottom: 6px; }
  input[type=email], input[type=password], input[type=text] {
    width: 100%; height: 46px; padding: 0 16px; background: rgba(255, 255, 255, 0.12); color: #ffffff;
    border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 14px; font: inherit; font-size: 14px;
  }
  input:focus { outline: none; border-color: #8ec8e0; box-shadow: 0 0 0 3px rgba(142, 200, 224, 0.28); }
  button {
    background: #00d1c2; color: #0b0b12; border: 1.5px solid transparent; height: 46px; padding: 0 22px;
    border-radius: 999px; font: inherit; font-size: 14px; font-weight: 700; cursor: pointer;
    margin-top: 12px;
  }
  button:hover { background: #2ee0d2; }
  button.secondary { background: rgba(255, 255, 255, 0.12); color: #ffffff; border-color: rgba(255, 255, 255, 0.22); }
  button.secondary:hover { background: rgba(255, 255, 255, 0.2); }
  button:focus-visible, a:focus-visible { outline: 2px solid #ffffff; outline-offset: 3px; }
  .row { display: flex; gap: 12px; align-items: center; }
  .row > * { flex: 1; }
  a { color: #8ec8e0; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .err { color: #f5556e; font-size: 13px; margin: 12px 0; }
  .ok { color: #4fb94f; font-size: 13px; margin: 12px 0; }
  .stat-row { display: flex; gap: 16px; }
  .stat { flex: 1; background: rgba(255, 255, 255, 0.12); border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 20px; padding: 16px; }
  .stat-label { color: rgba(255, 255, 255, 0.74); font-size: 11px; font-weight: 700; letter-spacing: 0.2em; text-transform: uppercase; }
  .stat-value { font-family: "Space Grotesk", system-ui, sans-serif; font-size: 28px; font-weight: 700; letter-spacing: -0.03em; margin-top: 4px; }
  .stat-value.green { color: #4fb94f; }
  pre.code {
    background: #0b0b12; border: 1px solid rgba(255, 255, 255, 0.16); border-radius: 14px;
    padding: 14px; font-size: 12px; overflow-x: auto; white-space: pre-wrap;
    color: #c5e4f2; font-family: "JetBrains Mono", ui-monospace, Menlo, monospace;
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid rgba(255, 255, 255, 0.12); }
  th { color: rgba(255, 255, 255, 0.74); font-weight: 500; }
  .topup-pill {
    display: inline-block; padding: 6px 16px; border: 1px solid rgba(255, 255, 255, 0.22);
    border-radius: 999px; cursor: pointer; margin-right: 8px;
  }
  .topup-pill label { margin: 0; color: #ffffff; cursor: pointer; }
  .topup-pill:hover { border-color: #8ec8e0; }
`;

const layout = (title: string, body: string) => `<!DOCTYPE html>
<html lang="es"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Kiba</title>
<style>${css}</style>
</head><body>${body}</body></html>`;

/* ── OAuth consent (/auth/consent) — tema oscuro, liquid glass ── */

const consentCss = `
  @import url("https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap");

  *, *::before, *::after { box-sizing: border-box; }

  body {
    margin: 0;
    min-height: 100vh;
    background: #111111;
    color: #ffffff;
    color-scheme: dark;
    font-family: "Poppins", ui-sans-serif, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  a { color: #8ec8e0; text-decoration: none; font-weight: 500; }
  a:hover { text-decoration: underline; }

  .consent-page {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    position: relative;
    overflow: hidden;
  }

  .consent-halo {
    position: absolute;
    max-width: none;
    transform: translate(-50%, -50%);
    pointer-events: none;
  }
  .consent-halo--blue { left: 62%; top: 34%; }
  .consent-halo--violet { left: 30%; top: 72%; }

  .consent-card {
    position: relative;
    z-index: 1;
    width: 100%;
    max-width: 440px;
    background: rgba(255, 255, 255, 0.12);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 26px;
    padding: 32px 30px 28px;
    box-shadow: 0 8px 25px rgba(0, 0, 0, 0.22);
    backdrop-filter: blur(22px) saturate(140%);
    -webkit-backdrop-filter: blur(22px) saturate(140%);
  }

  .consent-brand img {
    width: 56px;
    height: 30px;
    display: block;
    object-fit: contain;
    margin-bottom: 24px;
  }

  .consent-app {
    font-family: "Space Grotesk", ui-sans-serif, system-ui, sans-serif;
    font-size: 30px;
    font-weight: 700;
    line-height: 1.05;
    letter-spacing: -0.04em;
    margin: 0 0 8px;
  }

  .consent-sub {
    color: rgba(255, 255, 255, 0.78);
    font-size: 14.5px;
    line-height: 1.5;
    margin: 0 0 20px;
  }

  .consent-who {
    display: flex;
    align-items: center;
    gap: 10px;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 14px;
    padding: 11px 14px;
    margin-bottom: 22px;
    font-size: 13.5px;
    color: #ffffff;
    overflow-wrap: anywhere;
  }

  .consent-who .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #4fb94f;
    flex-shrink: 0;
  }

  .consent-label {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.2em;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.78);
    margin: 0 0 6px;
  }

  .consent-scopes {
    list-style: none;
    padding: 0;
    margin: 0 0 4px;
  }

  .consent-scopes li {
    display: flex;
    gap: 12px;
    align-items: flex-start;
    padding: 11px 0;
    color: #ffffff;
    font-size: 14px;
    line-height: 1.45;
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  }

  .consent-scopes li:last-child { border-bottom: 0; }

  .consent-scopes .tick {
    flex-shrink: 0;
    width: 20px;
    height: 20px;
    border-radius: 6px;
    background: #4fb94f;
    color: #0b0b12;
    font-size: 12px;
    font-weight: 700;
    line-height: 20px;
    text-align: center;
  }

  .consent-btn-primary {
    width: 100%;
    height: 54px;
    margin-top: 20px;
    border-radius: 999px;
    font-family: inherit;
    font-size: 15px;
    font-weight: 700;
    color: #0b0b12;
    cursor: pointer;
    border: 0;
    background: #00d1c2;
    transition: background 140ms, box-shadow 140ms;
  }

  .consent-btn-primary:hover {
    background: #2ee0d2;
    box-shadow: 0 10px 30px rgba(0, 209, 194, 0.28);
  }

  .consent-btn-ghost {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 50px;
    margin-top: 10px;
    border-radius: 999px;
    font-family: inherit;
    font-size: 14px;
    font-weight: 700;
    cursor: pointer;
    text-decoration: none;
    background: rgba(255, 255, 255, 0.12);
    color: #ffffff;
    border: 1.5px solid rgba(255, 255, 255, 0.22);
    transition: background 140ms;
  }

  .consent-btn-ghost:hover {
    background: rgba(255, 255, 255, 0.2);
    text-decoration: none;
  }

  .consent-btn-primary:focus-visible,
  .consent-btn-ghost:focus-visible,
  a:focus-visible {
    outline: 2px solid #ffffff;
    outline-offset: 3px;
  }

  .consent-check {
    width: 48px;
    height: 48px;
    margin: 0 0 18px;
    border-radius: 12px;
    background: #4fb94f;
    color: #0b0b12;
    font-size: 26px;
    font-weight: 700;
    line-height: 48px;
    text-align: center;
  }

  .consent-foot {
    text-align: center;
    color: rgba(255, 255, 255, 0.66);
    font-size: 13px;
    margin: 18px 0 0;
    line-height: 1.45;
  }
`;

const consentLayout = (title: string, body: string) => `<!DOCTYPE html>
<html lang="es"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/png" href="/favicon.png" />
<title>${escapeHtml(title)} · Kiba</title>
<style>${consentCss}</style>
</head><body>${body}</body></html>`;

/* ── Auth pages (login / signup) — mismo diseño oscuro que el dashboard ── */

const authLayout = (title: string, body: string) => `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/png" href="/favicon.png" />
<link rel="stylesheet" href="/auth.css" />
<title>${escapeHtml(title)} · Kiba</title>
</head><body>${body}</body></html>`;

/** Chevrón de píxel: siete bloques de 12×6 en escalera. */
function pixelChevron(color: string): string {
  const rects = [0, 6, 12, 18, 12, 6, 0]
    .map((x, i) => `<rect x="${x}" y="${i * 6}" width="12" height="6" fill="currentColor"/>`)
    .join('');
  return `<svg class="auth-chevron" width="30" height="42" viewBox="0 0 30 42" style="color:${color}" aria-hidden="true">${rects}</svg>`;
}

/** Mascota de la columna izquierda (versiones para fondo oscuro) y el color de sus chevrones. */
const AUTH_MASCOTS = {
  star: { src: '/auth/mascota-estrella.png', width: 238, height: 190, left: 'var(--c-yellow)', right: 'var(--c-green)' },
  triangle: { src: '/auth/mascota-triangulo.png', width: 205, height: 210, left: 'var(--c-green)', right: 'var(--c-yellow)' },
} as const;

const AUTH_PW_TOGGLE_SCRIPT = `<script>
(function(){
  document.querySelectorAll('[data-pw-toggle]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var wrap = btn.closest('.auth-input-wrap');
      var input = wrap && wrap.querySelector('input');
      if (!input) return;
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'Hide' : 'Show';
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    });
  });
})();
</script>`;

function authPasswordToggle(): string {
  return `<button type="button" class="auth-input-toggle" data-pw-toggle aria-label="Show password" aria-pressed="false">Show</button>`;
}

function authEmailField(): string {
  return `<div class="auth-field">
    <label class="auth-label" for="email">Email</label>
    <input id="email" class="auth-input" type="email" name="email" autocomplete="email" required placeholder="you@example.com">
  </div>`;
}

function authPasswordField(opts: { autocomplete: string; placeholder: string; minlength?: number; invalid?: boolean }): string {
  const minAttr = opts.minlength ? ` minlength="${opts.minlength}"` : '';
  const invalidAttr = opts.invalid ? ' aria-invalid="true" aria-describedby="auth-error"' : '';
  return `<div class="auth-field">
    <label class="auth-label" for="password">Password</label>
    <div class="auth-input-wrap">
      <input id="password" class="auth-input auth-input--toggle" type="password" name="password" autocomplete="${opts.autocomplete}" required${minAttr}${invalidAttr} placeholder="${escapeHtml(opts.placeholder)}">
      ${authPasswordToggle()}
    </div>
  </div>`;
}

function authError(error?: string): string {
  return error
    ? `<p class="auth-error" id="auth-error" role="alert"><span class="auth-error__icon" aria-hidden="true">!</span>${escapeHtml(error)}</p>`
    : '';
}

function authShell(opts: {
  headerPrompt: string;
  headerLinkLabel: string;
  headerLinkHref: string;
  /** Título en dos partes: la segunda va resaltada sobre amarillo. */
  titleLead: string;
  titleMark: string;
  /** El resaltado va en su propia línea (acceso) o a continuación (registro). */
  titleStacked?: boolean;
  subtitle: string;
  mascot: keyof typeof AUTH_MASCOTS;
  /** El formulario (columna derecha). */
  body: string;
}): string {
  const m = AUTH_MASCOTS[opts.mascot];
  const stacked = opts.titleStacked ? ' auth-title--stacked' : '';

  return `<div class="auth-page">
  <img class="auth-halo auth-halo--blue" src="/auth/halo-azul.svg" width="940" height="760" alt="" aria-hidden="true" />
  <img class="auth-halo auth-halo--violet" src="/auth/halo-violeta.svg" width="720" height="660" alt="" aria-hidden="true" />
  <header class="auth-header">
    <a href="/" class="auth-brand" aria-label="Kiba home">
      <img src="/logo-mark-white.png" alt="Kiba" class="auth-brand-logo" width="68" height="36" />
    </a>
    <div class="auth-header-cta">
      <span class="auth-header-prompt">${escapeHtml(opts.headerPrompt)}</span>
      <a href="${escapeHtml(opts.headerLinkHref)}" class="auth-header-btn">${escapeHtml(opts.headerLinkLabel)}</a>
    </div>
  </header>
  <main class="auth-main">
    <section class="auth-intro">
      <h1 class="auth-title${stacked}"><span>${escapeHtml(opts.titleLead)}</span> <mark class="auth-title__mark">${escapeHtml(opts.titleMark)}</mark></h1>
      <p class="auth-subtitle">${escapeHtml(opts.subtitle)}</p>
      <div class="auth-mascot" aria-hidden="true">
        ${pixelChevron(m.left)}
        <img src="${m.src}" alt="" width="${m.width}" height="${m.height}" class="auth-mascot__img" />
        ${pixelChevron(m.right)}
      </div>
    </section>
    <section class="auth-panel">
      ${opts.body}
    </section>
  </main>
  <footer class="auth-footer">
    <span>© 2026 Kiba Technologies, Inc.</span>
    <span class="auth-footer-sep" aria-hidden="true">•</span>
    <a href="${escapeHtml(DASHBOARD_URL)}/privacy">Privacy</a>
    <span class="auth-footer-sep" aria-hidden="true">•</span>
    <a href="${escapeHtml(DASHBOARD_URL)}/terms">Terms</a>
  </footer>
</div>
${AUTH_PW_TOGGLE_SCRIPT}`;
}


export function landingView(loggedIn: boolean): string {
  return layout(
    'Kiba',
    `<div class="wrap-wide">
      <h1>Kiba</h1>
      <p class="muted">Marketplace descentralizado de servicios con pagos x402 en Stellar</p>

      <div class="panel">
        <h2 style="margin-top:0">¿Cómo funciona?</h2>
        <p>1. Crea cuenta · 2. Carga saldo con tarjeta · 3. Conecta tu asistente de IA</p>
        <p>Tu asistente paga automáticamente a servicios especializados con micro-pagos en Stellar.</p>
        <p>Tú nunca tocas cripto. El gateway custodia una wallet por ti y firma las transacciones.</p>
      </div>

      <div class="row">
        ${loggedIn
          ? '<a href="/dashboard"><button>Ir a mi dashboard</button></a>'
          : '<a href="/signup"><button>Crear cuenta</button></a><a href="/login"><button class="secondary">Ya tengo cuenta</button></a>'
        }
      </div>
    </div>`,
  );
}

export function signupView(error?: string, next?: string): string {
  const action = next ? `/signup?next=${encodeURIComponent(next)}` : '/signup';
  const loginHref = next ? `/login?next=${encodeURIComponent(next)}` : '/login';
  const form = `<form class="auth-form" method="POST" action="${action}">
      ${authEmailField()}
      ${authPasswordField({ autocomplete: 'new-password', placeholder: '8+ characters', minlength: 6, invalid: !!error })}
      ${authError(error)}
      <button type="submit" class="auth-submit">Create account →</button>
      <div class="auth-divider">
        <span class="auth-divider-line"></span>
        <span>or</span>
        <span class="auth-divider-line"></span>
      </div>
      <p class="auth-footer-link">Already have an account?<a href="${loginHref}">Log in</a></p>
    </form>`;

  return authLayout(
    'Create account',
    authShell({
      headerPrompt: 'Already have an account?',
      headerLinkLabel: 'Log in',
      headerLinkHref: loginHref,
      titleLead: 'Create',
      titleMark: 'account',
      subtitle: 'Start calling services in seconds.',
      mascot: 'triangle',
      body: form,
    }),
  );
}

export function loginView(error?: string, next?: string): string {
  const action = next ? `/login?next=${encodeURIComponent(next)}` : '/login';
  const signupHref = next ? `/signup?next=${encodeURIComponent(next)}` : '/signup';
  const connecting = !!next && next.includes('/auth/consent');
  const subtitle = connecting
    ? 'Log in to authorize the connection with your Kiba account.'
    : 'Log in to your Kiba account.';

  const form = `<form class="auth-form" method="POST" action="${action}">
      ${authEmailField()}
      ${authPasswordField({ autocomplete: 'current-password', placeholder: 'Enter your password', invalid: !!error })}
      <p class="auth-forgot-wrap"><a href="${escapeHtml(DASHBOARD_URL)}/forgot-password" class="auth-forgot">Forgot password?</a></p>
      ${authError(error)}
      <button type="submit" class="auth-submit">Sign in →</button>
      <div class="auth-divider">
        <span class="auth-divider-line"></span>
        <span>or</span>
        <span class="auth-divider-line"></span>
      </div>
      <p class="auth-footer-link">No account?<a href="${signupHref}">Sign up free</a></p>
    </form>`;

  return authLayout(
    'Log in',
    authShell({
      headerPrompt: 'New to Kiba?',
      headerLinkLabel: 'Sign up free',
      headerLinkHref: signupHref,
      titleLead: 'Welcome',
      titleMark: 'back',
      titleStacked: true,
      subtitle,
      mascot: 'star',
      body: form,
    }),
  );
}

interface DashboardData {
  email: string;
  creditUsd: number;
  walletLamports: number;
  walletSol: number;
  walletUsd: number;
  totalUsd: number;
  totalSol: number;
  walletPubkey: string;
  transactions: { type: string; amount_lamports: number; service: string | null; created_at: number }[];
}

export function dashboardView(data: DashboardData): string {
  const txRows = data.transactions
    .slice(0, 20)
    .map((t) => {
      const date = new Date(t.created_at * 1000).toLocaleString();
      const sign = t.type === 'topup' ? '+' : '-';
      const usd = (Math.abs(t.amount_lamports) / 1e9 * 150).toFixed(4);
      return `<tr><td>${date}</td><td>${t.type}${t.service ? ` · ${t.service}` : ''}</td><td>${sign}$${usd}</td></tr>`;
    })
    .join('');

  return layout(
    'Dashboard',
    `<div class="wrap-wide">
      <h1>Dashboard</h1>
      <p class="muted">${escapeHtml(data.email)} · <a href="/logout">cerrar sesión</a></p>

      <div class="stat-row" style="margin-bottom:12px">
        <div class="stat">
          <div class="stat-label">Total disponible</div>
          <div class="stat-value green">$${data.totalUsd.toFixed(2)}</div>
          <div class="muted" style="font-size:12px;margin-top:4px">${data.totalSol.toFixed(4)} SOL</div>
        </div>
        <div class="stat">
          <div class="stat-label">Crédito USD</div>
          <div class="stat-value">$${data.creditUsd.toFixed(2)}</div>
          <div class="muted" style="font-size:12px;margin-top:4px">se gasta primero</div>
        </div>
        <div class="stat">
          <div class="stat-label">Saldo wallet on-chain</div>
          <div class="stat-value">${data.walletSol.toFixed(4)} <span style="font-size:14px;color:rgba(255,255,255,.74)">SOL</span></div>
          <div class="muted" style="font-size:12px;margin-top:4px">≈ $${data.walletUsd.toFixed(2)}</div>
        </div>
      </div>

      <div class="panel">
        <h2 style="margin-top:0">Recargar crédito (mockup)</h2>
        <p class="muted">Demo: en producción sería Stripe Checkout. Aquí simula carga directa al crédito USD.</p>
        <form method="POST" action="/topup">
          <span class="topup-pill"><label><input type="radio" name="amount" value="5" checked> $5</label></span>
          <span class="topup-pill"><label><input type="radio" name="amount" value="10"> $10</label></span>
          <span class="topup-pill"><label><input type="radio" name="amount" value="25"> $25</label></span>
          <button type="submit">Cargar (demo)</button>
        </form>
      </div>

      <div class="panel">
        <h2 style="margin-top:0">Fondear tu wallet on-chain</h2>
        <p class="muted">¿Prefieres usar tu propia SOL? Envía desde Phantom/Solflare a la dirección de tu wallet custodia. Una vez confirmada, su saldo se gasta automáticamente cuando se acabe el crédito USD.</p>
        <label style="margin-top:8px">Tu wallet custodia (devnet)</label>
        <div class="row" style="align-items:stretch">
          <input type="text" id="wallet-pubkey" readonly value="${escapeHtml(data.walletPubkey)}" style="flex:3;font-family:ui-monospace,Menlo,monospace;font-size:12px">
          <button type="button" onclick="copyWallet()" class="secondary" style="flex:1;margin-top:0">Copiar</button>
          <a href="/dashboard" style="flex:1"><button type="button" class="secondary" style="width:100%;margin-top:0">Refrescar</button></a>
        </div>
        <p class="muted" style="margin-top:12px;font-size:12px">⚠ Esta es una wallet de devnet. Cualquier SOL enviado a otra red se perderá.</p>
        <script>
          function copyWallet() {
            const el = document.getElementById('wallet-pubkey');
            el.select();
            navigator.clipboard.writeText(el.value);
            event.target.textContent = '✓ Copiado';
            setTimeout(() => { event.target.textContent = 'Copiar'; }, 1500);
          }
        </script>
      </div>

      <div class="panel">
        <h2 style="margin-top:0">Conectar tu asistente de IA</h2>
        <p class="muted">Para Claude Code, Cursor, o cualquier IDE con MCP support, agrega:</p>
        <pre class="code">{
  "mcpServers": {
    "kiba": {
      "command": "npx",
      "args": ["-y", "kiba-mcp"]
    }
  }
}</pre>
        <p class="muted">Cuando arranques tu IDE, te abrirá una página para autorizar este MCP a usar tu cuenta. Cero API keys, cero copy-paste.</p>
      </div>

      <div class="panel">
        <h2 style="margin-top:0">Historial reciente</h2>
        ${data.transactions.length === 0
          ? '<p class="muted">No hay transacciones aún.</p>'
          : `<table><thead><tr><th>Fecha</th><th>Tipo</th><th>Monto</th></tr></thead><tbody>${txRows}</tbody></table>`
        }
      </div>
    </div>`,
  );
}

/** OAuth consent — external auth window (ChatGPT, Cursor, MCP). */
export function authorizeView(data: {
  clientName: string;
  email: string;
  balanceUsd: number;
  sessionId: string;
}): string {
  return consentLayout(
    'Autorizar acceso',
    `<div class="consent-page">
      <img class="consent-halo consent-halo--blue" src="/auth/halo-azul.svg" width="940" height="760" alt="" aria-hidden="true" />
      <img class="consent-halo consent-halo--violet" src="/auth/halo-violeta.svg" width="720" height="660" alt="" aria-hidden="true" />
      <div class="consent-card">
        <div class="consent-brand"><img src="/logo-mark-white.png" alt="Kiba" width="56" height="30" /></div>
        <h1 class="consent-app">${escapeHtml(data.clientName)}</h1>
        <p class="consent-sub">quiere conectarse a tu cuenta de Kiba</p>
        <div class="consent-who"><span class="dot"></span> ${escapeHtml(data.email)} · Saldo $${data.balanceUsd.toFixed(2)}</div>
        <p class="consent-label">Esta aplicación podrá:</p>
        <ul class="consent-scopes">
          <li><span class="tick">✓</span> Descubrir y llamar servicios en tu nombre</li>
          <li><span class="tick">✓</span> Descontar micro-pagos de tu saldo</li>
          <li><span class="tick">✓</span> Ver tu balance e historial de transacciones</li>
        </ul>
        <form method="POST" action="/auth/authorize">
          <input type="hidden" name="session_id" value="${escapeHtml(data.sessionId)}">
          <button type="submit" class="consent-btn-primary">Autorizar</button>
          <a href="/dashboard" class="consent-btn-ghost">Cancelar</a>
        </form>
        <p class="consent-foot">Puedes revocar el acceso cuando quieras desde tu dashboard.</p>
      </div>
    </div>`,
  );
}

export function authorizedView(): string {
  return consentLayout(
    'Autorizado',
    `<div class="consent-page">
      <img class="consent-halo consent-halo--blue" src="/auth/halo-azul.svg" width="940" height="760" alt="" aria-hidden="true" />
      <img class="consent-halo consent-halo--violet" src="/auth/halo-violeta.svg" width="720" height="660" alt="" aria-hidden="true" />
      <div class="consent-card">
        <div class="consent-brand"><img src="/logo-mark-white.png" alt="Kiba" width="56" height="30" /></div>
        <div class="consent-check" aria-hidden="true">✓</div>
        <h1 class="consent-app">Conectado</h1>
        <p class="consent-sub">Tu app de IA ya tiene acceso a Kiba. Puedes cerrar esta pestaña.</p>
        <a href="/dashboard" class="consent-btn-ghost">Ir al dashboard</a>
      </div>
    </div>`,
  );
}
