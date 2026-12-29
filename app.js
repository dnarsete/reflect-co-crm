/* =========================================================
   The Reflect Co — Rep CRM
   Supabase-backed SPA. Phase 2: real shared data + real auth.
   ========================================================= */

const { createClient } = window.supabase;
const sb = createClient(
  window.REFLECT_CONFIG.SUPABASE_URL,
  window.REFLECT_CONFIG.SUPABASE_KEY,
  { auth: { persistSession: true, autoRefreshToken: true } }
);

/* ---------- small utils ---------- */
const fmt$ = n => '$' + (Number(n||0)).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
/* Money is kept in whole cents and ALWAYS rounds UP to the next cent
   ($8.801 -> $8.81). An amount already in whole cents is left alone: the
   value is first cleaned of floating-point noise (0.1 + 0.2 comes out as
   0.30000000000000004) so that noise alone never adds a cent. Used for
   order subtotal, discount, tax, total, and per-order commission. */
const round2 = n => Math.ceil(Math.round(Number(n || 0) * 100 * 1e4) / 1e4) / 100;
/* Dates are in the business timezone (see tz below), not UTC. */
const todayISO = () => tz.today();
const startOfMonth = () => tz.today().slice(0,8) + '01';
const esc = s => String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
/* Permissive RFC-lite email check used anywhere the CRM validates an
   address client-side (resend invoice, contact save, etc.). One source
   so client + server don't drift; the server copy lives in
   supabase/functions/shopify-sync/index.ts. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* US-only phone normalization. Called from onblur on every phone input.
   Accepts any input (dashes, parens, dots, spaces, leading +1) and rewrites
   to a canonical XXX-XXX-XXXX. 11 digits starting with 1 → drop the 1.
   Anything else → left as typed so we don't destroy in-progress entries. */
function normalizeUSPhone(inputEl){
  if(!inputEl) return;
  const raw = String(inputEl.value || '').trim();
  if(!raw) return;
  const digits = raw.replace(/\D/g, '');
  let ten = digits;
  if(digits.length === 11 && digits.startsWith('1')) ten = digits.slice(1);
  if(ten.length !== 10) return; /* leave weird lengths alone — user may still be typing */
  inputEl.value = ten.slice(0,3) + '-' + ten.slice(3,6) + '-' + ten.slice(6);
}
/* Expose globally so inline onblur can call it without adding another prefix. */
window.normalizeUSPhone = normalizeUSPhone;

/* Global search normalizer — used by every search box in the CRM
   (accounts, orders, reps, materials, order-form's account picker).
   Makes searches symbol-tolerant: typing "Dans" matches "Dan's",
   "medspa wellness" matches "Medspa & Wellness", "cafe" matches
   "Café", "ACC0025" matches "ACC-0025", etc.

   Both sides of the compare pass through this — the search query AND
   the haystack — so mismatched punctuation, dashes, quotes, accents,
   and whitespace can never make a match fail. */
function normSearch(s){
  return String(s || '')
    .toLowerCase()
    /* Fold quote / dash variants first, before stripping anything. */
    .replace(/[‘’ʼ′]/g, "'")
    .replace(/[“”″]/g, '"')
    .replace(/[–—−]/g, '-')
    /* Fold diacritics: "café" → "cafe". */
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    /* Symbol tolerance — collapse any non-alphanumeric to a space so
       "Dan's" and "Dans" and "Dan-s" all normalize to "dan s" (then
       whitespace collapse below merges to "dans" when used as a word).
       Word-boundary matching in the callers handles the rest. */
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
window.normSearch = normSearch;

/* US state list — used to render dropdowns everywhere the CRM asks for a
   state. A dropdown eliminates typos, kills the browser-autofill hijack
   that was defaulting empty state fields to the user's saved profile
   state (which showed up in Shopify as e.g. "Colorado" on an Arizona
   address), and drops the placeholder-vs-value confusion entirely. */
const US_STATES = [
  ['AL','Alabama'],['AK','Alaska'],['AZ','Arizona'],['AR','Arkansas'],
  ['CA','California'],['CO','Colorado'],['CT','Connecticut'],['DE','Delaware'],
  ['DC','District of Columbia'],['FL','Florida'],['GA','Georgia'],['HI','Hawaii'],
  ['ID','Idaho'],['IL','Illinois'],['IN','Indiana'],['IA','Iowa'],
  ['KS','Kansas'],['KY','Kentucky'],['LA','Louisiana'],['ME','Maine'],
  ['MD','Maryland'],['MA','Massachusetts'],['MI','Michigan'],['MN','Minnesota'],
  ['MS','Mississippi'],['MO','Missouri'],['MT','Montana'],['NE','Nebraska'],
  ['NV','Nevada'],['NH','New Hampshire'],['NJ','New Jersey'],['NM','New Mexico'],
  ['NY','New York'],['NC','North Carolina'],['ND','North Dakota'],['OH','Ohio'],
  ['OK','Oklahoma'],['OR','Oregon'],['PA','Pennsylvania'],['RI','Rhode Island'],
  ['SC','South Carolina'],['SD','South Dakota'],['TN','Tennessee'],['TX','Texas'],
  ['UT','Utah'],['VT','Vermont'],['VA','Virginia'],['WA','Washington'],
  ['WV','West Virginia'],['WI','Wisconsin'],['WY','Wyoming'],
  ['PR','Puerto Rico'],['VI','US Virgin Islands'],['GU','Guam'],['AS','American Samoa'],['MP','Northern Mariana Islands'],
];
function usStateOptions(selectedCode){
  const sel = String(selectedCode || '').toUpperCase();
  return '<option value="">— select —</option>' +
    US_STATES.map(([c,n]) => `<option value="${c}" ${c===sel?'selected':''}>${c} — ${n}</option>`).join('');
}
window.usStateOptions = usStateOptions;

/* Return a signature data URL only if it's a valid inline image; empty string otherwise.
   Prevents XSS via an attacker-controlled orders.payment.signature (see security audit). */
const safeSignature = s => (typeof s === 'string' && /^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=]+$/.test(s)) ? s : '';

/* Whitelist Shopify invoice URLs before rendering them or opening them.
   Blocks javascript:, data:, and cross-origin URLs an attacker could store on the order. */
const safeShopifyUrl = u => (typeof u === 'string' && /^https:\/\/([a-z0-9-]+\.)*(myshopify\.com|shopify\.com)\//i.test(u)) ? u : '';

/* Timezone helper — the business runs on America/Denver. Reports date bounds
   are interpreted here so a rep setting "today" gets a full Denver day rather
   than a UTC day that leaks 6-7 hours of the next Denver day. */
const tz = {
  ZONE: 'America/Denver',
  _offsetMinutes(atUtcMs){
    /* Difference (in minutes) between wall-clock in ZONE and UTC at a moment. */
    const d = new Date(atUtcMs);
    const zoneStr = d.toLocaleString('en-US', { timeZone: tz.ZONE });
    const utcStr  = d.toLocaleString('en-US', { timeZone: 'UTC' });
    return (new Date(zoneStr).getTime() - new Date(utcStr).getTime()) / 60000;
  },
  /* Today's date in ZONE as 'YYYY-MM-DD'. (toISOString() gives the UTC
     date, which is already "tomorrow" from late afternoon in Denver.) */
  today(at){
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz.ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at || new Date());
    const get = t => parts.find(x => x.type === t).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  },
  /* A Date at local noon on today's ZONE date — safe to do month/day math on. */
  todayDate(){
    const [y, m, d] = tz.today().split('-').map(Number);
    return new Date(y, m - 1, d, 12, 0, 0);
  },
  /* 'YYYY-MM-DD' from a Date's own calendar parts (no UTC conversion). */
  fmtLocal(d){
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  },
  /* The ZONE calendar date of a stored timestamp. */
  dateOf(ts){
    if(!ts) return '';
    const d = new Date(ts);
    return isNaN(d) ? String(ts).slice(0, 10) : tz.today(d);
  },
  startOfDayUTC(dateStr){
    /* dateStr = 'YYYY-MM-DD'. Returns ISO UTC for 00:00:00 that day in ZONE. */
    const [y,m,d] = dateStr.split('-').map(Number);
    const naive = Date.UTC(y, m-1, d, 0, 0, 0);
    const off = tz._offsetMinutes(naive);
    return new Date(naive - off*60000).toISOString();
  },
  endOfDayUTC(dateStr){
    const [y,m,d] = dateStr.split('-').map(Number);
    const naive = Date.UTC(y, m-1, d, 23, 59, 59, 999);
    const off = tz._offsetMinutes(naive);
    return new Date(naive - off*60000).toISOString();
  }
};

/* In-memory caches (populated on login, refreshed on demand) */
const cache = {
  me: null,            // profiles row for the current user
  reps: [],            // all profiles (for admin dropdowns); reps see only themselves
  accountTypes: [],
  products: [],
  promotions: [],
  settings: {},
  accountTypeList(){ return cache.accountTypes.map(t=>t.name); }
};

/* ---------- UI helpers ---------- */
const ui = {
  modal(html){
    document.getElementById('modal').innerHTML = html;
    document.getElementById('modal-back').classList.add('show');
    /* Push a history entry so a trackpad two-finger swipe (browser
       back-gesture) fires popstate — the global listener at the bottom
       of this file catches it and closes the modal instead of letting
       the browser navigate away and wipe the form. */
    try { history.pushState({ reflectModal: 'primary' }, ''); } catch(_) {}
  },
  closeModal(){
    const el = document.getElementById('modal-back');
    if(!el || !el.classList.contains('show')) return;
    el.classList.remove('show');
    /* Tear down any modal-scoped auto-save listeners now that the
       modal is gone. Without this, listeners accumulate on every
       account open AND the stale listener fires on subsequent
       Forecast/Order modals that happen to use "f-" field ids. */
    try { if(typeof accounts !== 'undefined' && accounts._unbindAutoSave) accounts._unbindAutoSave(); } catch(_) {}
    try { if(typeof accounts !== 'undefined') accounts._currentAccountId = null; } catch(_) {}
    /* If our pushed state is still on top of the history stack, pop it
       so a subsequent back-gesture doesn't try to close nothing. The
       popstate listener sees the modal is already hidden and no-ops. */
    try { if(history.state?.reflectModal === 'primary') history.back(); } catch(_) {}
  },
  /* Secondary modal layer — overlays on top of the primary modal without
     replacing it. Used by the signature pad so the order form survives
     while a signature is being captured. */
  modal2(html){
    document.getElementById('modal2').innerHTML = html;
    document.getElementById('modal2-back').classList.add('show');
    try { history.pushState({ reflectModal: 'secondary' }, ''); } catch(_) {}
  },
  closeModal2(){
    const el = document.getElementById('modal2-back');
    if(!el || !el.classList.contains('show')) return;
    el.classList.remove('show');
    try { if(history.state?.reflectModal === 'secondary') history.back(); } catch(_) {}
  },
  toast(msg){
    const t = document.getElementById('toast');
    t.textContent = msg; t.classList.remove('hide');
    clearTimeout(ui._tt); ui._tt = setTimeout(()=>t.classList.add('hide'), 2400);
  },
  err(e){
    const msg = (e && (e.message || e.error_description || JSON.stringify(e))) || 'Something went wrong';
    console.error(e);
    ui.toast('⚠ ' + msg);
  },
  busy(on){ document.body.style.cursor = on ? 'progress' : ''; }
};

/* ---------- AUTH ---------- */
const auth = {
  async login(){
    const errEl = document.getElementById('auth-err');
    const email = (document.getElementById('auth-email').value||'').trim().toLowerCase();
    const pass  = (document.getElementById('auth-pass').value||'');
    if(!email || !pass){
      errEl.textContent = 'Enter email and password.'; errEl.classList.remove('hide'); return;
    }
    ui.busy(true);
    const { error } = await sb.auth.signInWithPassword({ email, password: pass });
    ui.busy(false);
    if(error){
      errEl.innerHTML = 'Sign-in failed: '+esc(error.message)+'.<br>If you don\'t have a password, close this section and use <b>✉️ Email me a sign-in link</b> above.';
      errEl.classList.remove('hide');
      return;
    }
    /* Check if MFA escalation is required */
    if(await security.needsMFA()){
      const r = await security.challengeForMFA();
      if(!r.ok){
        await sb.auth.signOut();
        errEl.textContent = 'Two-factor required: ' + (r.error || 'verification failed');
        errEl.classList.remove('hide');
        return;
      }
    }
    errEl.classList.add('hide');
    /* Fresh sign-in resets the absolute-timeout clock so a stale 12h+ timestamp
       in localStorage doesn't insta-log-out the user seconds after login. */
    try { absoluteTimeout.reset(); } catch(_){}
    await boot();
  },
  async signup(){
    const errEl = document.getElementById('auth-err');
    const extras = document.getElementById('signup-extras');
    const email = (document.getElementById('auth-email').value||'').trim().toLowerCase();
    const pass  = (document.getElementById('auth-pass').value||'');
    if(!email){
      errEl.classList.remove('ok'); errEl.classList.add('err');
      errEl.textContent = 'Email is required.';
      errEl.classList.remove('hide');
      return;
    }
    const strength = auth.passwordStrength(pass);
    if(!strength.ok){
      errEl.classList.remove('ok'); errEl.classList.add('err');
      errEl.textContent = strength.msg;
      errEl.classList.remove('hide');
      return;
    }
    /* Stage 1: expand the form to collect contact info */
    if(extras.classList.contains('hide')){
      extras.classList.remove('hide');
      document.getElementById('auth-signin-btn').classList.add('hide');
      document.getElementById('auth-signup-btn').textContent = 'Complete sign-up';
      errEl.classList.add('hide');
      setTimeout(()=>document.getElementById('su-name')?.focus(), 50);
      return;
    }
    /* Stage 2: validate required fields and submit */
    const name = (document.getElementById('su-name').value||'').trim();
    const cell = (document.getElementById('su-cell').value||'').trim();
    if(!name || !cell){
      errEl.classList.remove('ok'); errEl.classList.add('err');
      errEl.textContent = 'Full name and cell phone are required.';
      errEl.classList.remove('hide');
      return;
    }
    const metadata = {
      name,
      cell,
      company: (document.getElementById('su-company').value||'').trim(),
      street:  (document.getElementById('su-street').value||'').trim(),
      city:    (document.getElementById('su-city').value||'').trim(),
      state:   (document.getElementById('su-state').value||'').trim(),
      zip:     (document.getElementById('su-zip').value||'').trim()
    };
    ui.busy(true);
    const { error } = await sb.auth.signUp({ email, password: pass, options:{ data: metadata } });
    ui.busy(false);
    if(error){
      errEl.classList.remove('ok'); errEl.classList.add('err');
      errEl.textContent = 'Sign-up failed: '+error.message;
      errEl.classList.remove('hide');
      return;
    }
    errEl.classList.remove('err'); errEl.classList.add('ok');
    errEl.classList.remove('hide');
    errEl.innerHTML = 'Account created. Click <b>Sign in</b> with the same credentials.';
    /* Collapse the extras + restore the Sign-in button */
    extras.classList.add('hide');
    document.getElementById('auth-signin-btn').classList.remove('hide');
    document.getElementById('auth-signup-btn').textContent = 'Create account';
  },
  /* Sign out and leave a one-line reason for the sign-in screen (shown by boot()). */
  async logoutWithNotice(msg){
    try { sessionStorage.setItem('reflectco.signout_notice', String(msg || '')); } catch(_){}
    return auth.logout();
  },
  async logout(){
    absoluteTimeout.clear();
    await sb.auth.signOut();
    location.reload();
  },
  async resetPassword(){
    const errEl = document.getElementById('auth-err');
    const email = (document.getElementById('auth-email').value||'').trim().toLowerCase();
    if(!email){
      errEl.textContent = 'Enter your email above, then click "Forgot password?".'; errEl.classList.remove('hide'); return;
    }
    ui.busy(true);
    const { error } = await sb.auth.resetPasswordForEmail(email, {
      redirectTo: location.origin + location.pathname + '#reset'
    });
    ui.busy(false);
    if(error){ errEl.textContent = 'Reset failed: '+error.message; errEl.classList.remove('hide'); return; }
    errEl.classList.remove('err'); errEl.classList.add('ok'); errEl.classList.remove('hide');
    errEl.innerHTML = '✉️ Check your inbox ('+esc(email)+') for a reset link. Open it on this device to set a new password.';
  },
  /* Passwordless sign-in via magic link. Rep enters their email, clicks the
     button, then clicks the link that lands in their inbox → auto signed in.
     Uses Supabase's built-in OTP flow with the email-link format.
     Requires "Email" auth provider enabled in the Supabase project (default). */
  async magicLink(){
    const errEl = document.getElementById('auth-err');
    const email = (document.getElementById('auth-email').value||'').trim().toLowerCase();
    if(!email){
      errEl.textContent = 'Enter your email above, then click "Email me a sign-in link".';
      errEl.classList.remove('hide'); errEl.classList.remove('ok'); errEl.classList.add('err');
      return;
    }
    ui.busy(true);
    /* Pre-check: skip the actual signInWithOtp call if the email isn't in
       our system. Prevents a mistyped address from consuming Supabase's
       per-IP rate limit — a shared IP (co-working, cafe) with one typo
       could otherwise lock every rep out for 60 seconds. */
    try {
      const preflight = await sb.rpc('email_exists', { p_email: email });
      if(preflight.error === null && preflight.data === false){
        ui.busy(false);
        errEl.textContent = "This email isn't in our system yet. Ask your admin to add you from the Reps tab — you'll get a fresh invite link.";
        errEl.classList.remove('hide'); errEl.classList.remove('ok'); errEl.classList.add('err');
        return;
      }
      /* If the RPC doesn't exist yet (migration not run), fall through to the
         real signInWithOtp call — Supabase will still gate on shouldCreateUser. */
    } catch(_) { /* fall through */ }
    const { error } = await sb.auth.signInWithOtp({
      email,
      options: {
        emailRedirectTo: location.origin + location.pathname,
        /* shouldCreateUser: false means the link will only work for existing
           users. Set true to allow first-time sign-in via magic link — but
           note: for a rep-first CRM you probably want admin to add reps
           explicitly, so keep this false. */
        shouldCreateUser: false
      }
    });
    ui.busy(false);
    if(error){
      /* Translate Supabase's cryptic errors into actionable messages. */
      const raw = String(error.message || '');
      let human = 'Sign-in link failed: ' + raw;
      if(/Signups not allowed|not authorized/i.test(raw)){
        human = "This email isn't in our system yet. Ask your admin to add you from the Reps tab — you'll get a fresh invite link.";
      } else if(/security purposes|only request this after|rate limit|too many|for security/i.test(raw)){
        /* Extract the seconds-to-wait if Supabase told us. */
        const m = /after (\d+) seconds?/i.exec(raw);
        const wait = m ? m[1] : '60';
        human = `A sign-in link was just sent — check your inbox (and spam folder). If you need a new one, wait ${wait} seconds and click again. Old links are still valid for up to 1 hour.`;
      }
      errEl.textContent = human;
      errEl.classList.remove('hide'); errEl.classList.remove('ok'); errEl.classList.add('err');
      return;
    }
    errEl.classList.remove('err'); errEl.classList.add('ok'); errEl.classList.remove('hide');
    errEl.innerHTML = '✉️ Sign-in link sent to <b>'+esc(email)+'</b>. Open it on this device to sign in. Link expires in 1 hour.';
  },
  async applyRecoveryFlow(){
    /* Fires ONLY for password-reset links. Supabase now ships THREE URL shapes:
         legacy hash    →  #access_token=…&type=recovery
         manual override →  #reset
         PKCE (current)  →  ?code=…  (Supabase-JS auto-exchanges, then fires
                                       the PASSWORD_RECOVERY event — the flag
                                       below is set by that event listener)
       Magic-link and invite links also carry access_token in the hash, but
       they must NOT trigger this modal — reps invited via magic link don't
       have (or need) a password. */
    /* Do NOT match on ?code= alone — magic-link PKCE also uses ?code=. Rely
       on Supabase-JS's PASSWORD_RECOVERY event (which fires only after the
       code exchange has confirmed the token type is recovery). */
    const isRecovery =
      auth._recoveryEvent === true ||
      /(^|[#&])type=recovery(&|$)/.test(location.hash) ||
      location.hash === '#reset';
    if(!isRecovery) return;
    /* SECURITY: hide both auth screen and app so the dashboard/data is
       not visible under the modal. Restored on submit via location.reload(). */
    auth._recoveryPending = true;
    document.getElementById('auth')?.classList.add('hide');
    document.getElementById('app')?.classList.add('hide');
    setTimeout(()=>{
      ui.modal(`
        <h3>Set a new password</h3>
        <p class="muted" style="font-size:13px;margin:0 0 12px">Choose a strong password — at least 12 characters, or 10+ with letters, numbers, and a symbol.</p>
        <div id="pwr-err" class="alert err hide" style="margin-bottom:10px"></div>
        <div style="margin-bottom:10px">
          <label>New password</label>
          <input id="pwr-new" type="password" autocomplete="new-password" autocapitalize="none" spellcheck="false"/>
        </div>
        <div style="margin-bottom:10px">
          <label>Confirm password</label>
          <input id="pwr-conf" type="password" autocomplete="new-password" autocapitalize="none" spellcheck="false"/>
        </div>
        <div class="row" style="gap:8px">
          <button class="icon-btn primary" onclick="auth.submitRecovery()">Set password</button>
        </div>
      `);
      setTimeout(()=>document.getElementById('pwr-new')?.focus(), 50);
    }, 200);
  },
  async submitRecovery(){
    const errEl = document.getElementById('pwr-err');
    const show = (m)=>{ errEl.textContent = m; errEl.classList.remove('hide'); };
    const p1 = document.getElementById('pwr-new').value || '';
    const p2 = document.getElementById('pwr-conf').value || '';
    if(p1 !== p2){ show('Passwords do not match.'); return; }
    const check = auth.passwordStrength(p1);
    if(!check.ok){ show(check.msg); return; }
    ui.busy(true);
    const { error } = await sb.auth.updateUser({ password: p1 });
    ui.busy(false);
    if(error){ show('Failed: '+error.message); return; }
    ui.closeModal();
    alert('Password updated. You are now signed in.');
    history.replaceState(null, '', location.pathname);
    location.reload();
  },
  /* Password policy: min 14 chars, or 10+ with ≥3 of {upper, lower, digit, symbol}.
     Also rejects the top few common patterns. Server-side breach checking is done
     by Supabase Auth (see HARDENING.md for the dashboard toggle). */
  passwordStrength(pw){
    pw = String(pw||'');
    if(pw.length < 10) return { ok:false, msg:'Password must be at least 10 characters.' };
    if(pw.length >= 12) return { ok:true };
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(r => r.test(pw)).length;
    if(classes < 3) return { ok:false, msg:'Short passwords need 3 of: lowercase, uppercase, number, symbol. Or use 12+ characters.' };
    if(/^password|^123456|^qwerty|^letmein|^admin/i.test(pw)) return { ok:false, msg:'That password is too common. Pick something less predictable.' };
    return { ok:true };
  },
  user(){ return cache.me; },
  isAdmin(){ return !!cache.me && cache.me.role === 'admin'; },
  repId(){ return cache.me ? cache.me.rep_id : null; }
};

/* ---------- DATA: profiles ---------- */
const profiles = {
  async loadMe(uid){
    const { data, error } = await sb.from('profiles').select('*').eq('id', uid).single();
    if(error) throw error;
    cache.me = data;
    return data;
  },
  async loadReps(){
    /* reps_public() is a SECURITY DEFINER RPC that returns:
         - the caller's own row (for reps — zero visibility into other reps)
         - all rows (for admins — needed for rep management, reports, messaging).
       PII columns (cell, address, tax_id, commission) are never in this result;
       admins can get those via loadReps → cache.repsFull below.

       Falls back to a self-only query if the RPC hasn't been created yet
       (i.e. supabase/security-hardening.sql not yet run — see HARDENING.md).
       The fallback preserves the "reps see only themselves" behavior so the
       lockdown is effective even before the SQL migration is run. */
    let { data, error } = await sb.rpc('reps_public');
    if(error && /does not exist|not found|schema cache/i.test(error.message||'')){
      const uid = (await sb.auth.getUser()).data.user?.id;
      const isAdmin = !!(cache.me && cache.me.role === 'admin');
      const q = isAdmin
        ? await sb.from('profiles').select('id, rep_id, name, email, role, disabled, territory').order('name')
        : await sb.from('profiles').select('id, rep_id, name, email, role, disabled, territory').eq('id', uid);
      data = q.data; error = q.error;
    }
    if(error) throw error;
    cache.reps = data || [];
    /* Belt-and-suspenders — even if the reps_public RPC or a fallback query
       ever returns other reps' rows to a non-admin (misconfigured migration,
       stale RLS, whatever), force cache.reps to self-only here. Every UI
       dropdown / lookup that iterates cache.reps then only ever sees the
       calling rep. Zero visibility into other reps' rep_ids, names, or
       emails. Admins are unaffected — they still get the full list. */
    if(cache.me && cache.me.role !== 'admin'){
      const uid = (await sb.auth.getUser()).data.user?.id;
      cache.reps = cache.reps.filter(r => r.id === uid);
    }
    /* Admins also fetch the full rows so commission math and management views work. */
    if(cache.me && cache.me.role === 'admin'){
      const full = await sb.from('profiles').select('*').order('name');
      cache.repsFull = full.data || [];
    } else {
      cache.repsFull = [];
    }
  },
  /* Commission % lookup. Only admins ever see other reps' commissions;
     a rep can only look up their own (which comes from cache.me). */
  commissionFor(repId){
    if(!repId) return 0;
    if(cache.repsFull && cache.repsFull.length){
      const f = cache.repsFull.find(r=>r.rep_id===repId);
      if(f && typeof f.commission === 'number') return f.commission;
    }
    if(cache.me && cache.me.rep_id === repId && typeof cache.me.commission === 'number'){
      return cache.me.commission;
    }
    return 0;
  }
};

/* ---------- DATA: reference (types, products, promos, settings) ---------- */
const ref = {
  async loadAll(){
    /* Products query tries the strict "live only" filter first (deleted_at
       IS NULL AND archived_at IS NULL). If the DB doesn't have those columns
       yet — because supabase/trash-system.sql (or products-trash.sql) hasn't
       been run — fall back to a plain select so the app still boots. */
    const productsQ = async () => {
      let r = await sb.from('products').select('*').is('deleted_at', null).is('archived_at', null).order('name');
      if(r.error && /archived_at/i.test(r.error.message||'')){
        r = await sb.from('products').select('*').is('deleted_at', null).order('name');
      }
      if(r.error && /deleted_at/i.test(r.error.message||'')){
        r = await sb.from('products').select('*').order('name');
      }
      return r;
    };
    const [t,p,pr,s] = await Promise.all([
      sb.from('account_types').select('*').order('sort_order'),
      productsQ(),
      sb.from('promotions').select('*').order('code'),
      sb.from('settings').select('*')
    ]);
    if(t.error) throw t.error;
    if(p.error) throw p.error;
    if(pr.error) throw pr.error;
    if(s.error) throw s.error;
    cache.accountTypes = t.data || [];
    cache.products = p.data || [];
    cache.promotions = pr.data || [];
    cache.settings = {};
    (s.data||[]).forEach(r => cache.settings[r.key] = r.value);
  },
  shipDefault(){ return Number(cache.settings.shipping_default ?? 30); },
  taxRateDefault(){ return Number(cache.settings.tax_rate_default ?? 0.0881); },
  taxLabelDefault(){ return String(cache.settings.tax_label_default ?? 'Colorado + Denver County'); },
  highDiscPct(){ return Number(cache.settings.high_discount_alert_pct ?? 20); },
  reorderDays(){ return Number(cache.settings.reorder_due_days ?? 45); },
  lowStock(){ return Number(cache.settings.low_stock_threshold ?? 25); },
  company(){ return cache.settings.company || {name:'The Reflect Co', website:'thereflectco.com', address:''} }
};

/* ---------- NAV ---------- */
const nav = {
  go(view){
    document.querySelectorAll('.view').forEach(v=>v.classList.add('hide'));
    document.getElementById('view-'+view).classList.remove('hide');
    document.querySelectorAll('.nav-btn').forEach(b=>b.classList.toggle('active', b.dataset.view===view));
    if(view==='dashboard') dashboard.render();
    if(view==='accounts')  accounts.render();
    if(view==='orders')    orders.render();
    if(view==='promos')    promos.render();
    if(view==='reports')   reports.init();
    if(view==='forecast')  forecasts.render();
    if(view==='reminders') reminders.render();
    if(view==='profile')   profile.render();
    if(view==='reps')      adminPanel.renderRepsAndInvites();
    if(view==='materials') materials.render();
    if(view==='cs')        cs.init();
    if(view==='admin')     adminPanel.render();
  }
};

/* ---------- DASHBOARD ---------- */
const dashboard = {
  async render(){
    document.getElementById('who').textContent = (cache.me.name || cache.me.email) + (auth.isAdmin()?' · Admin':' · Rep');
    document.getElementById('role-pill').textContent = auth.isAdmin()?'Admin':'Rep';

    /* Test-mode banner — persistent, top of screen, unmistakable. Only
       renders once; kept on every render so it survives view changes. */
    if(cache.me && cache.me.test_mode && cache.me.role !== 'admin'){
      if(!document.getElementById('reflect-testmode-banner')){
        const b = document.createElement('div');
        b.id = 'reflect-testmode-banner';
        b.textContent = '🧪 TEST MODE — orders you finalize will NOT push to Shopify. No invoices. No emails. No real transactions.';
        Object.assign(b.style, {
          position:'sticky', top:'0', left:'0', right:'0',
          background:'#8a5a00', color:'#fff', textAlign:'center',
          padding:'6px 10px', fontWeight:'600', fontSize:'12px',
          letterSpacing:'0.02em', zIndex:'2147483646',
          borderBottom:'2px solid #d4a017'
        });
        document.body.prepend(b);
      }
    } else {
      const existing = document.getElementById('reflect-testmode-banner');
      if(existing) existing.remove();
    }

    /* counts */
    const [accCount, mtdAll] = await Promise.all([
      accounts.count(),
      orders.listMTD()
    ]);
    /* Same rules as the Reports default view, so these tiles and the
       Reports numbers agree: customer has paid, and the order has product
       revenue (not shipping-only or a $0 sample). */
    const mtdOrders = (mtdAll || []).filter(o => {
      const productRev = Number(o.total || 0) - Number(o.shipping || 0) - Number(o.tax || 0);
      return productRev > 0 && reports._paymentStatus(o) === 'paid';
    });
    const rev = (mtdOrders||[]).reduce((s,o)=>s+Number(o.total||0),0);
    const comm = (mtdOrders||[]).reduce((s,o)=>{
      return s + reports._comm(o);
    }, 0);
    document.getElementById('kpi-accounts').textContent = accCount;
    document.getElementById('kpi-orders').textContent   = mtdOrders.length;
    document.getElementById('kpi-rev').textContent      = fmt$(rev);
    document.getElementById('kpi-comm').textContent     = fmt$(comm);

    /* alerts */
    const alertsEl = document.getElementById('alerts');
    const alerts = [];

    /* Admin-only: MFA enrollment nudge. Persistent until MFA is enrolled. */
    if(auth.isAdmin()){
      try{
        const factors = await security.listFactors();
        if(!factors.all.length){
          alerts.push({
            lvl:'warn', html:true,
            text:`🔐 <b>Two-factor authentication is required for admin accounts.</b> Tap <a href="#" onclick="security.openSettings();return false" style="color:var(--brand);text-decoration:underline">🔒 Security</a> to enroll (~60 sec).`
          });
        }
      } catch(_){}
    }

    /* Admin-only: low-stock product alerts. Reps don't see inventory levels. */
    if(auth.isAdmin()){
      const lowStock = cache.products.filter(p=>p.stock<=ref.lowStock());
      lowStock.forEach(p=>alerts.push({lvl:'warn', text:`Low stock — ${p.name} (${p.stock} left)`, html:false}));
    }

    /* Admin messages: todos, promos, announcements, 1-on-1 messages */
    try{
      const mr = await sb.from('rep_messages').select('id,kind,title,body,recipient_rep_id,created_at')
        .order('created_at',{ascending:false}).limit(10);
      if(!mr.error){
        (mr.data||[]).forEach(m=>{
          const icon = {announcement:'📢', promo:'🏷', todo:'✅', message:'💬'}[m.kind] || '📌';
          const lvl  = m.kind === 'todo' ? 'warn' : (m.kind === 'promo' ? 'ok' : 'info');
          const titleHtml = m.title ? `<b>${esc(m.title)}</b> · ` : '';
          alerts.push({ lvl, html:true, text: `${icon} ${titleHtml}${esc(m.body)}` });
        });
      }
    } catch(_){}

    /* Reorder + new-account alerts (relevant for reps and admin).
       Perf: fetch the most-recent placed_at for all 30 accounts in ONE query
       instead of 30 sequential lastForAccount() calls. */
    const myAccts = await accounts.list();
    /* Scan every account the rep has, not just the newest 30. The old
       slice(0,30) silently excluded exactly the long-tenured customers
       most likely to be overdue — reps with >30 accounts never saw
       reorder alerts for their older book. Renamed `window` → `scope`
       to avoid shadowing the global `window` object. */
    const scope = myAccts;
    const ids = scope.map(a => a.id);
    const lastByAcct = {};
    if(ids.length){
      const or = await sb.from('orders')
        .select('account_id, placed_at')
        .in('account_id', ids)
        .not('is_test','is',true)
        .order('placed_at', { ascending: false });
      if(!or.error && or.data){
        or.data.forEach(o => {
          if(!lastByAcct[o.account_id]) lastByAcct[o.account_id] = o.placed_at;
        });
      }
    }
    for(const a of scope){
      const last = lastByAcct[a.id];
      if(last){
        const days = Math.floor((Date.now()-new Date(last))/86400000);
        if(days>=ref.reorderDays()) alerts.push({lvl:'info', html:false, text:`${a.business_name||a.account_number} due for reorder (${days}d since last)`});
      } else {
        const days = Math.floor((Date.now()-new Date(a.created_at))/86400000);
        if(days>14) alerts.push({lvl:'info', html:false, text:`${a.business_name||a.account_number} has no orders yet (${days}d old)`});
      }
    }
    alertsEl.innerHTML = alerts.length
      ? alerts.slice(0,10).map(a=>{
          const lvlCls = a.lvl==='warn' ? 'warn' : (a.lvl==='ok' ? 'ok' : '');
          const content = a.html ? a.text : esc(a.text);
          return `<div class="alert ${lvlCls}">${content}</div>`;
        }).join('')
      : '<div class="muted">All clear.</div>';
  }
};

/* ---------- ACCOUNTS ---------- */
const accounts = {
  /* Parses a US address string into { street, suite, city, state, zip }
     or returns null when it can't confidently identify state+zip.
     Handles the following pasted formats (single- or multi-comma):
       "123 Main St, Denver, CO 80210"
       "123 Main St, Ste 4, Denver, CO 80210"
       "123 Main St, 400, Denver, CO, 80206"                (comma around state)
       "123 Main St, Denver, CO, 80210, USA"                (trailing country)
       "425 S Cherry St Unit 160 Denver, CO 80246"          (single comma, unit inline)
       "425 S Cherry St Unit 160, Denver, CO 80246"         (unit inside street cell)
       "425 S Cherry St, Unit 160, Denver, CO 80246"        (unit its own cell)
       "425 S Cherry St, Denver CO 80246"                   (city+state on same side)
     Strategy: strip a trailing country suffix, then extract STATE+ZIP from
     the end via regex, then split what's left by comma. If commas give us
     ≥1 remainder, last comma-part is city; if ≥2, second-to-last may be
     a suite. If there are NO commas left, split off the last word as
     city (single-word-city assumption is a best-effort — worst case the
     rep fixes it). A unit marker inside `street` is peeled off. */
  _parseUsAddress(raw){
    let s = String(raw || '').trim();
    if(!s) return null;
    /* Strip a trailing country marker (with or without leading comma). */
    s = s.replace(/,?\s*(usa|united states|us)\s*$/i, '').trim();
    s = s.replace(/,\s*$/, '');
    /* Normalize " - " and " | " separators to commas. Some sites and
       business cards write "501 S. Cherry St - Suite 310 - Glendale,
       CO 80246" instead of using commas; the comma-based splitter
       below then handles it identically to a comma-separated line.
       Only touches dashes with spaces on BOTH sides, so "Route 66-A"
       and ZIP+4 like "80246-1234" are left alone. */
    s = s.replace(/\s+[-|]\s+/g, ', ');
    /* Peel ZIP off the end — OPTIONAL. If the rep didn't include a ZIP,
       we still parse street/city/state and leave ZIP blank for them to
       fill in. Was previously required, which blocked common input like
       "8015 W Alameda Ave, Denver, Colorado". */
    let zip = '';
    const zipMatch = /[,\s]+(\d{5})(?:-\d{4})?\s*$/.exec(s);
    if(zipMatch){
      zip = zipMatch[1];
      s = s.slice(0, zipMatch.index).trim().replace(/,\s*$/, '');
    }
    /* Peel STATE off the end. Accept either the 2-letter code ("CO") or
       the full name ("Colorado"), case-insensitive. Longest match wins
       so multi-word names like "New York" and "District of Columbia"
       resolve correctly. */
    const stateMap = Object.create(null);
    (typeof US_STATES !== 'undefined' ? US_STATES : []).forEach(pair => {
      stateMap[pair[0].toLowerCase()] = pair[0];
      stateMap[pair[1].toLowerCase()] = pair[0];
    });
    let state = '';
    for(const wordCount of [3, 2, 1]){
      const inner = wordCount === 1
        ? '([A-Za-z]+)'
        : `((?:[A-Za-z]+\\s+){${wordCount - 1}}[A-Za-z]+)`;
      const pattern = new RegExp(`[,\\s]+${inner}\\s*$`);
      const sm = pattern.exec(s);
      if(sm && stateMap[sm[1].toLowerCase()]){
        state = stateMap[sm[1].toLowerCase()];
        s = s.slice(0, sm.index).trim().replace(/,\s*$/, '');
        break;
      }
    }
    if(!state) return null;
    let head = s;
    if(!head) return null;
    /* Split what's before state+zip by comma. */
    const looksLikeUnit = (str) => /^(ste|suite|unit|apt|apartment|room|rm|floor|fl|bldg|building|#)\b/i.test(str) || /^\d+[A-Z]?$/i.test(str);
    let street = '', suite = '', city = '';
    const parts = head.split(',').map(x => x.trim()).filter(Boolean);
    if(parts.length >= 2){
      city = parts.pop();
      /* Pop every trailing unit-like part so multi-unit addresses like
         "Suite 120, Room 125" get combined into one suite value. */
      const unitParts = [];
      while(parts.length >= 2 && looksLikeUnit(parts[parts.length-1])){
        unitParts.unshift(parts.pop());
      }
      if(unitParts.length) suite = unitParts.join(', ');
      street = parts.join(', ');
    } else {
      /* Zero commas remaining — everything is "STREET [UNIT] CITY" glued
         by whitespace. Try to locate a unit marker as the anchor between
         street and city; otherwise fall back to last-word-is-city. */
      const unitMatch = /^(.+?)\s+(ste|suite|unit|apt|apartment|room|rm|floor|fl|bldg|building|#)\s*(\S+)\s+(.+)$/i.exec(head);
      if(unitMatch){
        street = unitMatch[1].trim();
        suite = `${unitMatch[2]} ${unitMatch[3]}`.trim();
        city = unitMatch[4].trim();
      } else {
        const words = head.split(/\s+/).filter(Boolean);
        if(words.length < 2) return null;
        city = words.pop();
        street = words.join(' ');
      }
    }
    /* Post-process: if street still contains a trailing "Ste 4"/"Unit 160"/
       "Room 5", peel it off. If we already have a suite (from comma parts),
       PREPEND the trailing marker so full order is preserved
       (e.g. "Suite 120, Room 125"). */
    if(street){
      const trailing = /[,\s]+(ste|suite|apt|apartment|unit|room|rm|floor|fl|bldg|building|#)\s*([\w-]+)\s*$/i.exec(street);
      if(trailing){
        const extracted = trailing[0].replace(/^[,\s]+/, '').trim();
        suite = suite ? `${extracted}, ${suite}` : extracted;
        street = street.slice(0, trailing.index).replace(/,\s*$/, '').trim();
      }
    }
    /* Post-process: if city text STARTS with a unit marker
       ("Suite 103 Lone Tree"), peel the unit off into suite so the city
       field is left with just the real city name. */
    if(city){
      const cityLead = /^(ste|suite|apt|apartment|unit|room|rm|floor|fl|bldg|building|#)\s*(\S+)\s+(.+)$/i.exec(city);
      if(cityLead){
        const extracted = `${cityLead[1]} ${cityLead[2]}`.replace(/^#\s+/, '#').trim();
        suite = suite ? `${suite}, ${extracted}` : extracted;
        city = cityLead[3].trim();
      }
    }
    /* Safety net: if "city" came out as a lone street-suffix word (St,
       Ave, Blvd, Dr, etc.), the state-peel probably ate a real city
       name. Return null so the rep's input is left untouched instead
       of filled with garbage. */
    if(/^(st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|pkwy|parkway|ln|lane|ct|court|pl|place|way|hwy|highway|trail|tr|cir|circle|loop|ter|terrace)$/i.test(city)){
      return null;
    }
    return { street, suite, city, state, zip };
  },

  /* Normalize a website entry so reps/admins can type "undoneaesthetic.com"
     and have it saved as "https://undoneaesthetic.com". Runs on blur
     and again at save-time so it works whether the user tabs out or
     clicks Save straight from the field.
     - Preserves an explicit http:// if the user typed it (some older
       sites don't support https — rare, but we don't override intent).
     - Does NOT auto-add "www" — many modern sites don't use www and
       forcing it can land on a cert mismatch. The server-side redirect
       handles www when the host actually uses it.
     - Returns null for empty input so the DB column stays NULL. */
  _normalizeWebsite(raw){
    let s = String(raw || '').trim();
    if(!s) return null;
    /* Already has a protocol? Keep it (just normalize the scheme to
       lowercase so "HTTP://..." doesn't look weird in the DB). */
    const protoMatch = /^(https?):\/\//i.exec(s);
    if(protoMatch){
      return protoMatch[1].toLowerCase() + s.slice(protoMatch[1].length);
    }
    /* Strip any accidental leading "//" (protocol-relative paste). */
    s = s.replace(/^\/+/, '');
    /* Reject obvious non-URLs (no dot anywhere) — leave as-is so the
       rep sees their typo instead of a bogus "https://typo" value. */
    if(!/\./.test(s)) return s;
    return 'https://' + s;
  },

  /* ==================== WEBSITE AUTOFILL ====================
     Fire the free scraper edge function with the Website field's value.
     Fills ONLY the fields the rep hasn't typed into — never clobbers
     anything they've already entered. Shows a small status line under
     the Website row with hit/miss summary and warnings from the server. */
  async _scrapeFromWebsite(){
    const webEl = document.getElementById('f-web');
    const statusEl = document.getElementById('f-scrape-status');
    const url = accounts._normalizeWebsite(webEl?.value || '');
    if(!url){
      if(statusEl){ statusEl.textContent = 'Enter a website first.'; statusEl.style.color = '#b91c1c'; }
      return;
    }
    webEl.value = url; // normalize what the rep typed before the request
    if(statusEl){ statusEl.textContent = 'Looking up…'; statusEl.style.color = 'var(--muted)'; }
    try {
      const session = await sb.auth.getSession();
      const token = session?.data?.session?.access_token;
      if(!token){ throw new Error('Not signed in.'); }
      const base = (window.REFLECT_CONFIG?.SUPABASE_URL || '').replace(/\/+$/, '');
      const res = await fetch(`${base}/functions/v1/scrape-business-info`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'apikey': window.REFLECT_CONFIG?.SUPABASE_KEY || '',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ url })
      });
      const data = await res.json();
      if(!res.ok){ throw new Error(data?.error || `HTTP ${res.status}`); }
      /* Fill only empty fields — never overwrite rep input. */
      const setIfEmpty = (id, value) => {
        if(!value) return false;
        const el = document.getElementById(id);
        if(!el) return false;
        if((el.value || '').trim()) return false;
        el.value = value;
        /* Fire input/change so the auto-save hooks pick it up. */
        try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch(_) {}
        try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch(_) {}
        return true;
      };
      const filled = [];
      if(setIfEmpty('f-bp',      data.phone))  filled.push('phone');
      if(setIfEmpty('f-em',      data.email))  filled.push('email');
      if(setIfEmpty('f-b-street',data.street)) filled.push('street');
      if(setIfEmpty('f-b-suite', data.suite))  filled.push('suite');
      if(setIfEmpty('f-b-city',  data.city))   filled.push('city');
      if(setIfEmpty('f-b-state', data.state))  filled.push('state');
      if(setIfEmpty('f-b-zip',   data.zip))    filled.push('ZIP');

      if(statusEl){
        if(filled.length){
          const warns = (data.warnings || []).join(' ');
          statusEl.textContent = `Filled: ${filled.join(', ')}.${warns ? ' ' + warns : ''}`;
          statusEl.style.color = '#15803d';
        } else {
          statusEl.textContent = (data.warnings || []).join(' ') || 'Nothing new to fill — all fields already have values.';
          statusEl.style.color = '#b91c1c';
        }
      }
    } catch (e) {
      if(statusEl){ statusEl.textContent = 'Lookup failed: ' + (e?.message || e); statusEl.style.color = '#b91c1c'; }
    }
  },

  /* ==================== AUTO-SAVE ====================
     Every field blur in the account modal persists to the DB in the
     background so a rep who gets interrupted mid-entry doesn't lose
     their typing. For a NEW account the row is INSERTED on the first
     save after Business name is non-empty; subsequent saves become
     UPDATEs against the new id. Shopify sync + dupe check + empty-
     email warn stay on the explicit Save button — auto-save is pure
     data persistence. A small "Saved just now" indicator next to the
     Save button is the only UI difference. */
  _autoSaveState: null,
  _bindAutoSave(){
    /* Clean up any previous session's listeners before attaching new
       ones — without this, each account open stacked another pair of
       listeners on document.body, and the stale listeners also fired
       on other modals (e.g. the Forecast form, which has fields
       starting with "f-"), silently updating the LAST-opened account
       with empty values from a completely different form. */
    if(accounts._autoSaveState){ accounts._unbindAutoSave(); }
    const modal = document.getElementById('modal-root') || document.body;
    const onFieldChange = (e) => {
      const el = e.target;
      if(!el || !el.id || !el.id.startsWith('f-')) return;
      if(el.tagName === 'BUTTON') return;
      /* Skip the Media Portal access input — it has its own save flow
         via the + Authorize button, not account-row persistence. */
      if(el.id === 'f-portal-new-email') return;
      /* HARD GATE: only run auto-save when the account edit modal is
         actually in the DOM. The anchor is #f-bn (account Business
         name) which only exists inside the account modal. If it's
         gone, we're on a different modal (Forecast, Order, Prospect,
         Reminder) that happens to share the f- id prefix. Bail. */
      if(!document.getElementById('f-bn')) return;
      accounts._queueAutoSave();
    };
    accounts._autoSaveState = {
      timer: null,
      busy: false,
      bound: true,
      /* Was this account created by auto-save in THIS modal session?
         If yes, the explicit Save needs to still run the "new account"
         Shopify push even though _currentAccountId is now set and
         isNew looks false. Without this, every auto-saved new account
         ended up in the CRM but never on Shopify. */
      createdByAutoSave: false,
      /* Field values as loaded, for "Undo changes" (existing accounts only). */
      snapshot: accounts._currentAccountId ? accounts._gatherFormPayload() : null,
      lastRow: null, dirtySinceSync: false,
      modal, handler: onFieldChange
    };
    modal.addEventListener('focusout', onFieldChange, true);
    modal.addEventListener('change',   onFieldChange, true);
  },
  _unbindAutoSave(){
    const st = accounts._autoSaveState;
    if(!st) return;
    /* Edits that auto-save wrote to a Shopify-linked account, with no
       explicit Save afterwards, are pushed now so Shopify doesn't drift
       from the CRM. Fire-and-forget; never for test-mode reps. */
    try {
      const row = st.lastRow;
      const inTest = !!(cache.me && cache.me.test_mode && cache.me.role !== 'admin');
      if(st.dirtySinceSync && row && row.id && row.shopify_customer_id && shopify.mode() === 'live' && !inTest){
        shopify.call('update_account', { account_id: row.id })
          .catch(e => console.warn('[auto-save] Shopify sync on close failed:', e?.message || e));
      }
    } catch(_){}
    try { st.modal.removeEventListener('focusout', st.handler, true); } catch(_){}
    try { st.modal.removeEventListener('change',   st.handler, true); } catch(_){}
    clearTimeout(st.timer);
    accounts._autoSaveState = null;
  },
  _queueAutoSave(){
    const st = accounts._autoSaveState;
    if(!st) return;
    clearTimeout(st.timer);
    /* 500ms debounce so a rep tabbing through five fields in a burst
       triggers one save at the end, not five racing updates. */
    st.timer = setTimeout(() => accounts._runAutoSave(), 500);
  },
  async _runAutoSave(){
    const st = accounts._autoSaveState;
    if(!st || st.busy) return;
    const businessName = (document.getElementById('f-bn')?.value || '').trim();
    const id = accounts._currentAccountId;
    /* New account — don't persist until a Business name exists.
       Prevents junk rows if a rep opens the form and bails. */
    if(!id && !businessName) return;

    st.busy = true;
    accounts._setSaveStatus('Saving…', 'pending');
    try {
      /* A NEW account is never created in the background while it looks
         like an existing one — otherwise the copy already exists by the
         time the Save button shows the duplicate warning. */
      if(!id){
        const dupes = await accounts._findDuplicateCandidates(null);
        if(dupes && dupes.length){
          accounts._setSaveStatus('Looks like an existing account — not auto-saved. Click Save to review.', 'err');
          return;
        }
      }
      const payload = accounts._gatherFormPayload();
      let q;
      if(id){
        q = await sb.from('accounts').update(payload).eq('id', id).select().single();
      } else {
        payload.created_by = (await sb.auth.getUser()).data.user?.id || null;
        q = await sb.from('accounts').insert(payload).select().single();
      }
      /* Legacy-column fallback — mirrors the explicit Save path at
         ~line 1667. If the structured-address columns aren't on the
         DB yet, re-send the legacy single-line columns only. */
      if(q.error && /business_street|business_suite|billing_street|billing_suite|billing_same_as_business|billing_city|billing_state|billing_zip|business_city|business_state|business_zip|website/.test(q.error.message || '')){
        const legacy = {
          business_name: payload.business_name, type: payload.type, billing_name: payload.billing_name,
          email: payload.email, cell: payload.cell, business_phone: payload.business_phone,
          business_address: payload.business_address, billing_address: payload.billing_address,
          sales_tax_license: payload.sales_tax_license, sales_tax_state: payload.sales_tax_state,
          tax_exempt: payload.tax_exempt, opt_in: payload.opt_in, rep_id: payload.rep_id,
          ...(payload.created_by ? { created_by: payload.created_by } : {})
        };
        if(id){
          q = await sb.from('accounts').update(legacy).eq('id', id).select().single();
        } else {
          q = await sb.from('accounts').insert(legacy).select().single();
        }
      }
      if(q.error) throw q.error;
      /* First save after INSERT — flip the modal into update mode so
         subsequent blurs become UPDATEs, and update the header text so
         the rep sees the assigned account number. Also mark the row as
         auto-save-created so the explicit Save still runs the Shopify
         push_account branch (it's gated on isNew, which goes false
         once _currentAccountId is set). Without this flag, every
         new account auto-saved then Save-clicked stayed CRM-only. */
      if(!id && q.data?.id){
        accounts._currentAccountId = q.data.id;
        st.createdByAutoSave = true;
        const header = document.querySelector('#modal-root h3');
        if(header && q.data.account_number){
          header.textContent = `Account · ${q.data.account_number}`;
        }
      }
      st.lastRow = q.data; st.dirtySinceSync = true; /* see _unbindAutoSave */
      accounts._setSaveStatus(`Saved · ${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})}`, 'ok');
    } catch (e) {
      console.error('[auto-save]', e);
      accounts._setSaveStatus('Auto-save failed — click Save manually', 'err');
    } finally {
      st.busy = false;
    }
  },
  /* Put the account back the way it was when this window was opened.
     Auto-save writes every field edit straight away, so without this a
     mistaken edit could not be backed out. Field values only — notes,
     contacts and reminders added meanwhile are separate records. */
  async undoChanges(){
    const st = accounts._autoSaveState;
    const id = accounts._currentAccountId;
    if(!st || !st.snapshot || !id){ ui.toast('Nothing to undo.'); return; }
    if(st.busy){ ui.toast('Still saving — try again in a moment.'); return; }
    if(!confirm('Undo every change made to this account since you opened it?\n\nNotes, contacts and reminders you added are not affected.')) return;
    clearTimeout(st.timer);
    const r = await sb.from('accounts').update(st.snapshot).eq('id', id).select('id');
    if(r.error){ ui.err(r.error); return; }
    if(!r.data || !r.data.length){ ui.toast('Undo did not go through.'); return; }
    st.dirtySinceSync = false; /* Shopify never received the undone edits */
    ui.closeModal();
    ui.toast('Changes undone.');
    accounts.render();
    accounts.open(id);
  },
  _gatherFormPayload(){
    const get = i => (document.getElementById(i)?.value || '').trim();
    const same = !!document.getElementById('f-billing-same')?.checked;
    const bStreet = get('f-b-street'), bSuite = get('f-b-suite'), bCity = get('f-b-city'), bState = get('f-b-state'), bZip = get('f-b-zip');
    const lStreet = get('f-l-street'), lSuite = get('f-l-suite'), lCity = get('f-l-city'), lState = get('f-l-state'), lZip = get('f-l-zip');
    const joinAddr = (s, su, c, st, z) => [
      [s, su].filter(Boolean).join(', '),
      [c, st].filter(Boolean).join(', '),
      z
    ].filter(Boolean).join(', ');
    return {
      business_name: get('f-bn'),
      type: get('f-type'),
      billing_name: get('f-rn'),
      email: get('f-em'),
      business_street: bStreet, business_suite: bSuite, business_city: bCity, business_state: bState, business_zip: bZip,
      billing_street: lStreet, billing_suite: lSuite, billing_city: lCity, billing_state: lState, billing_zip: lZip,
      billing_same_as_business: same,
      business_address: joinAddr(bStreet, bSuite, bCity, bState, bZip),
      billing_address:  joinAddr(lStreet, lSuite, lCity, lState, lZip),
      cell: get('f-cell'),
      business_phone: get('f-bp'),
      website: accounts._normalizeWebsite(document.getElementById('f-web')?.value),
      sales_tax_license: get('f-stl'),
      sales_tax_state: get('f-sts'),
      tax_exempt: !!document.getElementById('f-exempt')?.checked,
      opt_in: get('f-opt') === 'true',
      rep_id: (get('f-rep') || auth.repId() || null)
    };
  },
  _setSaveStatus(text, kind){
    const el = document.getElementById('acc-save-status');
    if(!el) return;
    el.textContent = text;
    el.dataset.kind = kind || '';
    /* Styling via inline style since the modal CSS doesn't own this. */
    const colors = { pending: 'var(--muted)', ok: '#15803d', err: '#b91c1c' };
    el.style.color = colors[kind] || 'var(--muted)';
    /* Fade a successful save line after a few seconds — don't clobber
       errors or pending states. */
    if(kind === 'ok'){
      clearTimeout(accounts._savedFadeT);
      accounts._savedFadeT = setTimeout(() => {
        if(el.textContent === text) el.textContent = '';
      }, 4000);
    }
  },

  /* Safety net for reps who paste (or browser-autofill) a full address
     into the Street field. Runs whenever the street text parses as a
     complete address (ends in ", ST NNNNN") — regardless of what's
     already in City/State/ZIP. That way a rep correcting an earlier
     address gets re-populated too. If the street DOESN'T parse
     (rep is mid-typing, or just entered a plain street), nothing is
     touched. Prefix `b` = business address, `l` = billing address. */
  _splitAddressIfPasted(prefix){
    const streetEl = document.getElementById(`f-${prefix}-street`);
    const suiteEl  = document.getElementById(`f-${prefix}-suite`);
    const cityEl   = document.getElementById(`f-${prefix}-city`);
    const stateEl  = document.getElementById(`f-${prefix}-state`);
    const zipEl    = document.getElementById(`f-${prefix}-zip`);
    if(!streetEl || !cityEl || !stateEl || !zipEl) return;
    const parsed = accounts._parseUsAddress(streetEl.value);
    if(!parsed) return;
    streetEl.value = parsed.street;
    cityEl.value = parsed.city;
    stateEl.value = parsed.state;
    /* ZIP: only overwrite if the parse actually found one. The parser
       now accepts addresses without a ZIP (e.g. "Denver, Colorado"), so
       filling with '' here would wipe a ZIP the rep typed into the ZIP
       field directly. */
    if(parsed.zip) zipEl.value = parsed.zip;
    /* Suite: overwrite if parsed value found one; leave alone otherwise
       (so a rep who added a suite by hand doesn't lose it when they
       re-paste a street-only correction). */
    if(parsed.suite && suiteEl) suiteEl.value = parsed.suite;
  },

  async count(){
    const { count, error } = await sb.from('accounts').select('*', { count:'exact', head:true });
    if(error){ ui.err(error); return 0; }
    return count || 0;
  },
  async list(){
    /* Nested select brings the account's non-deleted additional contacts back
       in one round-trip, so the search hay can match on contact fields
       without a second query per account. RLS still applies per-row. */
    const { data, error } = await sb.from('accounts')
      .select('*, contacts:account_contacts(id, name, title, phone, email, notes, deleted_at)')
      .order('created_at',{ascending:false});
    if(error){
      /* Fallback: if the account_contacts table doesn't exist yet (migration
         not run), the join returns an error. Fall back to a plain select so
         nothing else in the CRM breaks. */
      const fb = await sb.from('accounts').select('*').order('created_at',{ascending:false});
      if(fb.error){ ui.err(fb.error); return []; }
      return fb.data || [];
    }
    (data || []).forEach(a => {
      a.contacts = (a.contacts || []).filter(c => !c.deleted_at);
    });
    return data || [];
  },
  async render(){
    /* type filter */
    const tf = document.getElementById('acc-type-filter');
    const cur = tf.value;
    tf.innerHTML = '<option value="">All types</option>' + cache.accountTypeList().map(t=>`<option ${cur===t?'selected':''}>${t}</option>`).join('');

    /* rep filter (admin only). On first render in this session, default to
       admin's own rep_id so admin lands on their book of business. Once admin
       picks another value ("All reps" or a different rep), that choice sticks. */
    const rf = document.getElementById('acc-rep-filter');
    if(rf){
      const wantDefault = auth.isAdmin() && !accounts._repFilterDefaulted;
      const curR = wantDefault ? (auth.repId() || '') : rf.value;
      const reps = (cache.reps || []).filter(r => r.rep_id);
      rf.innerHTML = '<option value="">All reps</option>' + reps.map(r =>
        `<option value="${esc(r.rep_id)}" ${curR===r.rep_id?'selected':''}>${esc(r.name||r.email)} (${esc(r.rep_id)})</option>`
      ).join('');
      if(wantDefault){ accounts._repFilterDefaulted = true; }
    }
    const repFilter = (rf && auth.isAdmin()) ? rf.value : '';

    const q = normSearch(document.getElementById('acc-search').value || '');
    const words = q ? q.split(/\s+/).filter(Boolean) : [];
    const type = tf.value;
    const list = (await accounts.list()).filter(a=>{
      const contactHay = (a.contacts || []).map(c =>
        `${c.name||''} ${c.title||''} ${c.phone||''} ${c.email||''} ${c.notes||''}`
      ).join(' ');
      const hay = normSearch([a.business_name,a.billing_name,a.business_address,a.business_city,a.email,a.account_number,contactHay].filter(Boolean).join(' '));
      const matchesQ = !words.length || words.every(w => hay.includes(w));
      const matchesRep = !repFilter || a.rep_id === repFilter;
      return matchesQ && (!type || a.type===type) && matchesRep;
    });

    const wrap = document.getElementById('acc-list');
    if(!list.length){ wrap.innerHTML='<div class="muted">No accounts yet. Tap "+ New".</div>'; return; }
    wrap.innerHTML = list.map(a=>`
      <div class="list-item">
        <div class="grow">
          <div class="title">${esc(a.business_name||'(unnamed)')} <span class="badge info">${esc(a.type||'—')}</span></div>
          <div class="meta">${esc(a.account_number)} · ${esc(a.business_address||'no address')} · ${esc(a.email||'')}</div>
        </div>
        <button class="icon-btn" onclick="accounts.open('${a.id}')">Open</button>
      </div>
    `).join('');
  },
  async openNew(){ accounts.open(null) },
  async open(id){
    let a = null;
    if(id){
      const r = await sb.from('accounts').select('*').eq('id', id).single();
      if(r.error){ ui.err(r.error); return; }
      a = r.data;
    }
    const isNew = !a;
    const acc = a || {
      type:'Medical Spa', business_name:'', billing_name:'', business_address:'', billing_address:'',
      business_street:'', business_suite:'', business_city:'', business_state:'', business_zip:'',
      billing_street:'', billing_suite:'', billing_city:'', billing_state:'', billing_zip:'',
      billing_same_as_business:false,
      email:'', cell:'', business_phone:'', website:'', sales_tax_license:'', sales_tax_state:'',
      tax_exempt:false, opt_in:true, notes:[], rep_id: auth.repId()
    };
    /* Backfill new structured fields from the legacy single-line
       business_address / billing_address if the new fields are empty.
       Best-effort: whole string dropped into "street" so admin sees
       the data and can split it themselves. */
    if(!acc.business_street && acc.business_address){ acc.business_street = acc.business_address; }
    if(!acc.billing_street && acc.billing_address){ acc.billing_street = acc.billing_address; }
    const typeOpts = cache.accountTypeList().map(t=>`<option ${acc.type===t?'selected':''}>${t}</option>`).join('');
    const repOpts = cache.reps.length
      ? cache.reps.map(r=>`<option value="${esc(r.rep_id||'')}" ${acc.rep_id===r.rep_id?'selected':''}>${esc(r.name||r.email)} (${esc(r.rep_id||'no rep id')})</option>`).join('')
      : `<option>${esc(auth.repId()||'')}</option>`;
    ui.modal(`
      <h3>${isNew?'New account':'Account · '+esc(acc.account_number||'')}</h3>
      <div class="grid-2">
        <div><label>Business name</label><input id="f-bn" value="${esc(acc.business_name)}"/></div>
        <div><label>Account type</label><select id="f-type">${typeOpts}</select></div>
        <div><label>Billing responsible person</label><input id="f-rn" value="${esc(acc.billing_name)}"/></div>
        <div><label>Account email</label><input id="f-em" type="email" value="${esc(acc.email)}"/></div>
        <div><label>Cell (responsible)</label><input id="f-cell" type="tel" autocomplete="tel" inputmode="tel" placeholder="555-555-5555" value="${esc(acc.cell)}" onblur="normalizeUSPhone(this)"/></div>
        <div><label>Business phone</label><input id="f-bp" type="tel" autocomplete="tel" inputmode="tel" placeholder="555-555-5555" value="${esc(acc.business_phone)}" onblur="normalizeUSPhone(this)"/></div>
        <div style="grid-column:1/-1">
          <label>Website</label>
          <div class="row" style="gap:6px;align-items:stretch">
            <input id="f-web" type="url" value="${esc(acc.website||'')}" placeholder="https://…" autocapitalize="none" spellcheck="false" style="flex:1" onblur="this.value = accounts._normalizeWebsite(this.value) || ''"/>
            <button type="button" class="icon-btn ghost" title="Fetch phone / email / address from this website" onclick="accounts._scrapeFromWebsite()">🔍 Autofill</button>
          </div>
          <span id="f-scrape-status" style="font-size:12px;color:var(--muted)"></span>
        </div>
      </div>

      <!-- Business address block -->
      <div style="margin-top:12px;padding:10px;border:1px solid var(--line);background:var(--panel-2);border-radius:8px">
        <div style="font-weight:600;font-size:13px;margin-bottom:8px">📍 Business address</div>
        <div class="grid-2" style="grid-template-columns:2fr 1fr">
          <div><label>Street address</label><input id="f-b-street" value="${esc(acc.business_street||'')}" autocomplete="address-line1" onblur="accounts._splitAddressIfPasted('b')"/></div>
          <div><label>Suite / Apt / Unit</label><input id="f-b-suite" value="${esc(acc.business_suite||'')}" autocomplete="address-line2" placeholder="Ste 202"/></div>
        </div>
        <div class="grid-3" style="margin-top:8px">
          <div><label>City</label><input id="f-b-city" value="${esc(acc.business_city||'')}" autocomplete="address-level2"/></div>
          <div><label>State</label><select id="f-b-state" autocomplete="address-level1">${usStateOptions(acc.business_state)}</select></div>
          <div><label>ZIP</label><input id="f-b-zip" value="${esc(acc.business_zip||'')}" autocomplete="postal-code"/></div>
        </div>
        <div class="muted" style="font-size:11px;margin-top:6px">🇺🇸 United States</div>
      </div>

      <!-- "Same as" checkbox — save-time preference, non-destructive.
           Both blocks stay independently editable at all times. -->
      <div style="margin-top:8px">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;padding:8px 10px;background:rgba(80,200,120,0.08);border:1px solid var(--line);border-radius:6px">
          <input id="f-billing-same" type="checkbox" ${acc.billing_same_as_business?'checked':''} style="width:auto" onchange="accounts.toggleBillingSame(this.checked, true)"/>
          <span><b>Billing address is the same as business address</b> — check to save billing as a copy of the business address (whatever's typed below is ignored).</span>
        </label>
        <div id="f-billing-hint" class="muted" style="font-size:11px;margin-top:6px;padding:0 4px;display:${acc.billing_same_as_business?'block':'none'}">${acc.billing_same_as_business ? "When you save, the billing address will be recorded as a copy of the business address above — whatever's typed in these billing fields will be ignored. Uncheck to keep them independent." : ''}</div>
      </div>

      <div id="f-billing-block" style="margin-top:8px;padding:10px;border:1px solid var(--line);background:var(--panel-2);border-radius:8px">
        <div style="font-weight:600;font-size:13px;margin-bottom:8px">💳 Billing address</div>
        <div class="grid-2" style="grid-template-columns:2fr 1fr">
          <div><label>Street address</label><input id="f-l-street" value="${esc(acc.billing_street||'')}" autocomplete="address-line1" onblur="accounts._splitAddressIfPasted('l')"/></div>
          <div><label>Suite / Apt / Unit</label><input id="f-l-suite" value="${esc(acc.billing_suite||'')}" autocomplete="address-line2" placeholder="Ste 202"/></div>
        </div>
        <div class="grid-3" style="margin-top:8px">
          <div><label>City</label><input id="f-l-city" value="${esc(acc.billing_city||'')}" autocomplete="address-level2"/></div>
          <div><label>State</label><select id="f-l-state" autocomplete="address-level1">${usStateOptions(acc.billing_state)}</select></div>
          <div><label>ZIP</label><input id="f-l-zip" value="${esc(acc.billing_zip||'')}" autocomplete="postal-code"/></div>
        </div>
        <div class="muted" style="font-size:11px;margin-top:6px">🇺🇸 United States</div>
      </div>

      <div style="margin-top:12px;padding:10px;border:1px solid var(--line);background:var(--panel-2);border-radius:8px">
        <div style="font-weight:600;font-size:13px;margin-bottom:4px">👥 Additional contacts</div>
        <div class="muted" style="font-size:11px;margin:0 0 8px">Other people at this account beyond the billing contact. Any field here is searchable — a contact's name, phone, email, title, or notes will match this account in the Accounts search.</div>
        <div id="f-contacts-list"></div>
        <button type="button" class="icon-btn ghost" style="margin-top:8px" onclick="accounts.addContactRow()">+ Add contact</button>
      </div>

      ${!isNew ? `
      <div style="margin-top:12px;padding:10px;border:1px solid var(--line);background:var(--panel-2);border-radius:8px">
        <div style="font-weight:600;font-size:13px;margin-bottom:4px">🎬 Media portal access</div>
        <div class="muted" style="font-size:11px;margin:0 0 8px">Emails you've explicitly authorized to sign in at <a href="https://media.thereflectco.com" target="_blank" rel="noopener">media.thereflectco.com</a> for THIS account. Nothing is auto-added — every entry here is an admin decision.</div>
        <div id="f-portal-access-list"><div class="muted" style="font-size:12px">Loading…</div></div>
        ${auth.isAdmin() ? `
        <div class="row" style="gap:8px;margin-top:8px">
          <input id="f-portal-new-email" type="email" placeholder="add-someone@customer.com" style="flex:1" autocapitalize="none" spellcheck="false"/>
          <button type="button" class="icon-btn" onclick="accounts.addPortalEmail('${acc.id}')">+ Authorize email</button>
        </div>` : `<div class="muted" style="font-size:11px;margin-top:6px">Admin-only: your rep can request additions.</div>`}
      </div>` : ''}

      <div class="grid-2" style="margin-top:12px">
        <div><label>Sales tax license #</label><input id="f-stl" value="${esc(acc.sales_tax_license)}"/></div>
        <div><label>License state</label><select id="f-sts">${usStateOptions(acc.sales_tax_state)}</select></div>
        <div><label>Tax exempt</label>
          <label class="toggle"><input type="checkbox" id="f-exempt" ${acc.tax_exempt?'checked':''}/> <span>Do not charge sales tax</span></label>
        </div>
        <div><label>Opt-in to comms</label>
          <select id="f-opt"><option value="true" ${acc.opt_in?'selected':''}>Opted in</option><option value="false" ${!acc.opt_in?'selected':''}>Opted out</option></select>
        </div>
        <div><label>Assigned rep</label><select id="f-rep" ${auth.isAdmin()?'':'disabled'}>${repOpts}</select></div>
      </div>
      ${!isNew ? `
      <div class="card" style="margin-top:10px">
        <h2>Call / visit log</h2>
        <p class="muted" style="font-size:12px;margin:0 0 8px">${auth.isAdmin() ? 'Admin: full control over all notes.' : 'You can edit or delete your own notes for 24 hours after posting. After that they are locked.'}</p>
        <div id="acc-notes"></div>
        <div class="row" style="gap:8px;margin-top:8px">
          <input id="note-text" placeholder="Add a note (call, visit, geo check-in…)" onkeydown="if(event.key==='Enter')accounts.addNote('${acc.id}')"/>
          <button class="icon-btn" onclick="accounts.addNote('${acc.id}')">Add</button>
        </div>
      </div>
      <div class="card" style="margin-top:10px">
        <h2>🔔 Reminders</h2>
        <p class="muted" style="font-size:12px;margin:0 0 8px">Private to you. Pop-ups appear in the CRM when due. See all of yours in the <b>🔔 Reminders</b> tab.</p>
        <div id="acc-reminders"></div>
        <div class="row" style="gap:8px;margin-top:8px;flex-wrap:wrap">
          <input id="rem-title" placeholder="Follow up on order, send samples…" style="flex:2;min-width:200px"/>
          <input id="rem-when" type="datetime-local" style="flex:1;min-width:180px"/>
          <button class="icon-btn" onclick="reminders.addFromAccount('${acc.id}')">Set reminder</button>
        </div>
      </div>` : ''}
      ${!isNew && acc.shopify_customer_id ? `
      <div style="margin-top:12px;padding:10px;border:1px solid var(--line);background:rgba(212,160,23,0.06);border-radius:6px;font-size:12px">
        <div style="margin-bottom:6px"><b>Shopify link:</b> customer ID <code>${esc(acc.shopify_customer_id)}</code> · <span class="muted">If Shopify returns "Record is invalid" on this account's orders, the customer may have been deleted or merged in Shopify. Reset the link to fall back to email-based checkout.</span></div>
        <button class="icon-btn ghost" onclick="accounts.resetShopifyLink('${acc.id}')">🔗 Reset Shopify link</button>
      </div>` : ''}
      <div class="row" style="gap:8px;margin-top:12px;align-items:center;flex-wrap:wrap">
        <button class="icon-btn primary" onclick="accounts.save('${acc.id||''}', ${isNew})">Save</button>
        ${!isNew?`<button class="icon-btn danger" onclick="accounts.remove('${acc.id}')">Delete</button>`:''}
        <button class="icon-btn ghost" onclick="ui.closeModal()">Close</button>
        ${!isNew?`<button class="icon-btn ghost" onclick="accounts.undoChanges()" title="Put this account back the way it was when you opened it">↩ Undo changes</button>`:''}
        <span id="acc-save-status" style="font-size:12px;margin-left:4px"></span>
      </div>
    `);
    /* Trigger the "same as" initial state — if the checkbox is
       checked on open, disable the billing fields visually. */
    if(document.getElementById('f-billing-same')?.checked){
      accounts.toggleBillingSame(true);
    }
    accounts._currentAccountId = isNew ? null : acc.id;
    /* Attach auto-save after the modal DOM exists. Every field blur
       in this modal will debounce and persist to the DB. */
    accounts._bindAutoSave();
    if(!isNew){
      accounts.renderNotes(acc.id);
      reminders.renderAccountSection(acc.id);
      accounts._renderContacts(acc.id);
      accounts._renderPortalAccess(acc.id);
      /* Default the datetime picker to tomorrow 9am local so a
         one-click "Set reminder" without picking a time still lands
         somewhere sensible instead of erroring. */
      const rw = document.getElementById('rem-when');
      if(rw){
        const t = new Date(); t.setDate(t.getDate()+1); t.setHours(9,0,0,0);
        const pad = n => String(n).padStart(2,'0');
        rw.value = `${t.getFullYear()}-${pad(t.getMonth()+1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}`;
      }
    } else {
      /* Brand-new account — render an empty contact stub so contacts can
         be filled in immediately. They insert against the new account_id
         after the bottom Save creates the account row (see
         _saveAllContactRows called from accounts.save). */
      const cw = document.getElementById('f-contacts-list');
      if(cw) cw.innerHTML = accounts._contactRowHTML(null, {});
    }
  },
  /* --- Additional contacts (soft-deleted, 90-day retention on backend) --- */
  _contactRowHTML(id, c){
    const cid = id || `new-${Date.now()}-${Math.floor(Math.random()*1e6)}`;
    return `<div class="list-item" data-cid="${cid}" style="align-items:flex-start;flex-wrap:wrap;gap:8px">
      <div class="grow" style="min-width:280px">
        <div class="grid-3" style="grid-template-columns:2fr 1.5fr 1.5fr;gap:6px">
          <input placeholder="Name" data-fld="name" value="${esc(c.name||'')}" autocomplete="off"/>
          <input placeholder="Title / role" data-fld="title" value="${esc(c.title||'')}" autocomplete="off"/>
          <input placeholder="Phone" data-fld="phone" type="tel" inputmode="tel" value="${esc(c.phone||'')}" onblur="normalizeUSPhone(this)"/>
        </div>
        <div class="grid-2" style="margin-top:6px;gap:6px">
          <input placeholder="Email" data-fld="email" type="email" value="${esc(c.email||'')}" autocapitalize="none" spellcheck="false"/>
          <input placeholder="Notes" data-fld="notes" value="${esc(c.notes||'')}"/>
        </div>
      </div>
      <div style="display:flex;gap:4px;margin-top:4px">
        <button type="button" class="icon-btn primary" onclick="accounts.saveContact('${cid}')">Save</button>
        ${id ? `<button type="button" class="icon-btn danger" onclick="accounts.deleteContact('${id}')" title="Retained on backend 90 days">✕</button>` : ''}
      </div>
    </div>`;
  },
  async _renderContacts(accountId){
    const wrap = document.getElementById('f-contacts-list');
    if(!wrap || !accountId) return;
    const { data, error } = await sb.from('account_contacts')
      .select('*')
      .eq('account_id', accountId)
      .is('deleted_at', null)
      .order('created_at', { ascending: true });
    if(error){
      /* Table missing — feature not yet migrated. Hide the block gracefully. */
      wrap.innerHTML = '<div class="muted" style="font-size:12px">Contacts feature not yet available. Ask admin to run the account_contacts migration.</div>';
      return;
    }
    const rows = data || [];
    wrap.innerHTML = rows.length
      ? rows.map(c => accounts._contactRowHTML(c.id, c)).join('')
      : accounts._contactRowHTML(null, {});
  },
  addContactRow(){
    const wrap = document.getElementById('f-contacts-list');
    if(!wrap) return;
    /* Allow contact rows on brand-new accounts too — they insert with the
       new account_id after the bottom Save creates the account. */
    const holder = document.createElement('div');
    holder.innerHTML = accounts._contactRowHTML(null, {});
    wrap.appendChild(holder.firstElementChild);
  },

  /* --- Media portal access (v2 — portal_access table, 100% opt-in) --- */
  async _renderPortalAccess(accountId){
    const wrap = document.getElementById('f-portal-access-list');
    if(!wrap || !accountId) return;
    const { data, error } = await sb.from('portal_access')
      .select('id, email, disabled, added_at')
      .eq('account_id', accountId)
      .order('added_at', { ascending: true });
    if(error){
      wrap.innerHTML = `<div class="muted" style="font-size:12px">Portal access table missing. Run supabase/media-portal.sql from the reflect-media-portal repo.</div>`;
      return;
    }
    const rows = data || [];
    if(!rows.length){
      wrap.innerHTML = `<div class="muted" style="font-size:12px">Nobody authorized yet. Type an email below to grant access.</div>`;
      return;
    }
    const isAdmin = auth.isAdmin();
    wrap.innerHTML = rows.map(r => {
      const status = r.disabled
        ? `<span class="badge warn">revoked</span>`
        : `<span class="badge ok">active</span>`;
      let controls = '';
      if(isAdmin){
        if(r.disabled){
          controls += ` <button type="button" class="icon-btn" onclick="accounts.enablePortalEmail(${r.id})">Re-enable</button>`;
        } else {
          controls += ` <button type="button" class="icon-btn ghost" onclick="accounts.revokePortalEmail(${r.id})">Revoke</button>`;
        }
        controls += ` <button type="button" class="icon-btn danger" title="Permanently delete" onclick="accounts.deletePortalEmail(${r.id})">✕</button>`;
      }
      return `<div class="list-item" style="align-items:center;gap:8px">
        <div class="grow"><b>${esc(r.email)}</b> ${status}</div>
        <div>${controls}</div>
      </div>`;
    }).join('');
  },

  async addPortalEmail(accountId){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    const inp = document.getElementById('f-portal-new-email');
    const email = (inp?.value || '').trim().toLowerCase();
    if(!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){
      ui.toast('Enter a valid email address.'); return;
    }
    const r = await sb.from('portal_access').insert({
      account_id: accountId,
      email,
      added_by: (await sb.auth.getUser()).data.user?.id
    });
    if(r.error){
      const msg = r.error.message || '';
      if(/duplicate key|unique constraint/i.test(msg)){
        ui.toast('That email is already authorized for this account.');
      } else if(/staff email/i.test(msg)){
        ui.toast('Staff emails can\'t be portal users — they sign in through the CRM.');
      } else {
        ui.err(r.error);
      }
      return;
    }
    inp.value = '';
    ui.toast('Authorized. They can sign in at media.thereflectco.com now.');
    accounts._renderPortalAccess(accountId);
  },

  async revokePortalEmail(id){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    const r = await sb.from('portal_access').update({ disabled: true }).eq('id', id);
    if(r.error){ ui.err(r.error); return; }
    ui.toast('Revoked.');
    accounts._renderPortalAccess(accounts._currentAccountId);
  },

  async enablePortalEmail(id){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    const r = await sb.from('portal_access').update({ disabled: false }).eq('id', id);
    if(r.error){ ui.err(r.error); return; }
    ui.toast('Re-enabled.');
    accounts._renderPortalAccess(accounts._currentAccountId);
  },

  /* ---- Pre-save duplicate detection ----
     Reads the current form, queries existing accounts, returns any
     where ALL of the following are true:
       - Not the account being edited (if any)
       - Matches on name+city OR shared email OR street+city
     Fuzzy on name (trim + lowercase + strip common suffixes).
     This is INTENTIONALLY aggressive — a few false positives is
     better than silently creating a duplicate like ACC-0107 next to
     ACC-0203 and losing an invoice because of it. */
  async _findDuplicateCandidates(currentId, vals){
    const g = id => (document.getElementById(id)?.value || '').trim();
    /* `vals` lets callers without the account form on screen (prospect
       conversion) run the same check; by default the form is read. */
    const v = vals || { name: g('f-bn'), email: g('f-em'), city: g('f-b-city'), street: g('f-b-street') };
    const name = String(v.name || '').trim();
    const email = String(v.email || '').trim().toLowerCase();
    const city = String(v.city || '').trim().toLowerCase();
    const street = String(v.street || '').trim().toLowerCase();
    const normName = (s) => String(s || '')
      .toLowerCase().trim()
      .replace(/\s+/g, ' ')
      .replace(/[,.]/g, '')
      /* Common misspellings - normalize to catch them */
      .replace(/opthalmology/g, 'ophthalmology')
      .replace(/opthal/g, 'ophthal')
      /* Strip common company-suffix noise so "ABC Spa" matches "ABC Spa LLC" */
      .replace(/\b(llc|inc|corp|co|ltd|pllc|pc)\b\.?$/g, '').trim();
    const nName = normName(name);
    const nCity = city.replace(/\s+/g,' ').trim();
    const nStreet = street.replace(/\s+/g,' ').trim();
    if(!nName && !email && !nStreet) return [];

    /* Pull a slim account projection to match against. Admin sees all;
       reps see their own (RLS). Both scopes are correct here — a rep
       shouldn't silently create a dup of another rep's account either,
       but they can only see their own matches, which is acceptable. */
    const r = await sb.from('accounts')
      .select('id, account_number, business_name, business_city, business_state, business_street, email, rep_id')
      .limit(5000);
    if(r.error || !r.data) return [];

    const matches = [];
    for(const a of r.data){
      if(currentId && a.id === currentId) continue;
      const aName = normName(a.business_name);
      const aCity = String(a.business_city||'').toLowerCase().trim();
      const aEmail = String(a.email||'').toLowerCase().trim();
      const aStreet = String(a.business_street||'').toLowerCase().trim();
      const byName = nName && aName && nName === aName && (!nCity || !aCity || nCity === aCity);
      const byEmail = email && aEmail && email === aEmail;
      const byStreet = nStreet && aStreet && nStreet === aStreet && nCity && aCity && nCity === aCity;
      if(byName || byEmail || byStreet){
        matches.push({
          id: a.id,
          account_number: a.account_number,
          business_name: a.business_name,
          business_city: a.business_city,
          business_state: a.business_state,
          business_street: a.business_street,
          email: a.email,
          rep_id: a.rep_id,
          reasons: [byName && 'same name', byEmail && 'same email', byStreet && 'same address'].filter(Boolean)
        });
      }
    }
    return matches;
  },

  /* The duplicate dialog sits on the secondary modal layer, on top of the
     account form. (It used to replace the form, so "Back to form" lost the
     rep's typing and "Save anyway" had no form left to save.) */
  /* "Open this account instead": close the dialog and the form, remove the
     unfinished copy auto-save may have created in this session, then open
     the existing account. */
  async _openExistingInstead(existingId){
    const st = accounts._autoSaveState;
    const draftId = (st && st.createdByAutoSave) ? accounts._currentAccountId : null;
    if(st) st.dirtySinceSync = false;
    ui.closeModal2();
    ui.closeModal();
    if(draftId && draftId !== existingId){
      const r = await sb.from('accounts').delete().eq('id', draftId).select('id');
      if(r.error || !r.data || !r.data.length){
        ui.toast('The unfinished copy could not be removed automatically — ask an admin to delete it.');
      }
      accounts.render();
    }
    accounts.open(existingId);
  },
  _showDupeConfirm(matches, currentId, isNew){
    const rows = matches.map(m => {
      const addr = [m.business_street, m.business_city, m.business_state].filter(Boolean).join(', ');
      return `<div class="list-item" style="align-items:flex-start;gap:8px;flex-wrap:wrap">
        <div class="grow">
          <div><b>${esc(m.business_name)}</b> · <span class="muted">${esc(m.account_number)}</span></div>
          <div class="muted" style="font-size:12px">${esc(addr)}${m.email ? ' · ' + esc(m.email) : ' · <i>no email on file</i>'}</div>
          <div style="margin-top:4px">${m.reasons.map(r => `<span class="badge warn">${esc(r)}</span>`).join(' ')}</div>
        </div>
        <button type="button" class="icon-btn" onclick="accounts._openExistingInstead('${m.id}')">Open this account instead</button>
      </div>`;
    }).join('');
    ui.modal2(`
      <h3>⚠ Possible duplicate${matches.length===1?'':'s'}</h3>
      <p class="muted" style="font-size:13px">Before ${isNew?'creating this new account':'saving these changes'}, double-check — one or more existing accounts look like the same business. Picking an existing one is almost always safer than making a new row.</p>
      ${rows}
      <div class="row" style="gap:8px;margin-top:14px;justify-content:flex-end">
        <button class="icon-btn ghost" onclick="ui.closeModal2()">Back to form</button>
        <button class="icon-btn danger" onclick="ui.closeModal2(); accounts.save('${currentId||''}', ${isNew}, true)">Save anyway (not a duplicate)</button>
      </div>
    `);
  },

  async deletePortalEmail(id){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    if(!confirm('Permanently delete this authorized email? Use "Revoke" instead if you want to keep the row for audit history.')) return;
    const r = await sb.from('portal_access').delete().eq('id', id);
    if(r.error){ ui.err(r.error); return; }
    ui.toast('Deleted.');
    accounts._renderPortalAccess(accounts._currentAccountId);
  },

  /* Save every contact row in the modal — new ones with content get
     inserted, existing ones always get updated. Called from
     accounts.save() so the bottom Save button commits everything even
     when the rep never clicked the per-row Save. Rows with all fields
     blank are ignored. Individual failures log but don't block the
     account save. */
  async _saveAllContactRows(accountId){
    if(!accountId) return;
    const rows = document.querySelectorAll('[data-cid]');
    for(const row of rows){
      const cid = row.getAttribute('data-cid');
      const get = fld => (row.querySelector(`[data-fld="${fld}"]`)?.value || '').trim();
      const payload = {
        name:  get('name'),
        title: get('title'),
        phone: get('phone'),
        email: get('email'),
        notes: get('notes')
      };
      const hasContent = Object.values(payload).some(v => v);
      const isNew = cid.startsWith('new-');
      try {
        if(isNew){
          if(!hasContent) continue;
          const r = await sb.from('account_contacts').insert({ ...payload, account_id: accountId });
          if(r.error) console.warn('[bulk contacts] insert failed', r.error);
          else if(payload.email) await accounts._grantContactPortalAccess(accountId, payload.email);
        } else if(hasContent){
          /* Existing contact — update in place. Skip if all fields were
             cleared (rep probably meant to leave it). */
          const r = await sb.from('account_contacts').update(payload).eq('id', cid);
          if(r.error) console.warn('[bulk contacts] update failed', r.error);
          else if(payload.email) await accounts._grantContactPortalAccess(accountId, payload.email);
        }
      } catch(e){ console.warn('[bulk contacts] row save failed', e); }
    }
  },
  /* When a contact is added OR a contact's email is changed, and the
     account has already been added to the media portal, auto-grant
     portal access to the new email. If the account has no portal_access
     rows, do nothing — this account isn't on the portal yet. */
  async _grantContactPortalAccess(accountId, email){
    const e = (email || '').trim().toLowerCase();
    if(!accountId || !e) return;
    const existing = await sb.from('portal_access').select('id').eq('account_id', accountId).limit(1);
    if(existing.error || !existing.data?.length) return;
    const userId = (await sb.auth.getUser()).data.user?.id;
    const r = await sb.from('portal_access').insert({ account_id: accountId, email: e, added_by: userId });
    if(r.error && !/duplicate key|unique constraint/i.test(r.error.message || '')){
      console.warn('[portal] auto-grant on contact save failed:', r.error);
    }
  },

  async saveContact(cid){
    const row = document.querySelector(`[data-cid="${CSS.escape(cid)}"]`);
    if(!row) return;
    const get = fld => (row.querySelector(`[data-fld="${fld}"]`)?.value || '').trim();
    const payload = {
      name:  get('name'),
      title: get('title'),
      phone: get('phone'),
      email: get('email'),
      notes: get('notes')
    };
    if(!Object.values(payload).some(v => v)){ ui.toast('Fill at least one field before saving.'); return; }
    const accountId = accounts._currentAccountId;
    if(!accountId){ ui.toast('Save the account first before adding contacts.'); return; }
    const isNew = cid.startsWith('new-');
    let r;
    if(isNew){
      r = await sb.from('account_contacts').insert({ ...payload, account_id: accountId }).select().single();
    } else {
      r = await sb.from('account_contacts').update(payload).eq('id', cid).select().single();
    }
    if(r.error){ ui.err(r.error); return; }
    if(payload.email) await accounts._grantContactPortalAccess(accountId, payload.email);
    ui.toast(isNew ? 'Contact added' : 'Contact saved');
    accounts._renderContacts(accountId);
    accounts._renderPortalAccess(accountId);
  },
  async deleteContact(id){
    if(!confirm('Delete this contact? It stays on the backend for 90 days before permanent removal.')) return;
    const r = await sb.from('account_contacts').update({ deleted_at: new Date().toISOString() }).eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    ui.toast('Contact deleted');
    accounts._renderContacts(accounts._currentAccountId);
  },
  async renderNotes(accountId, targetId){
    /* targetId lets other modules (e.g. forecasts) render the same
       account note stream into their own container. Defaults to the
       account edit modal's own 'acc-notes' div, falls through to
       'fc-acc-notes' so edit/delete triggered from the forecast modal
       still refresh the right section. */
    const nw = document.getElementById(targetId || 'acc-notes') || document.getElementById('fc-acc-notes');
    if(!nw) return;
    const { data, error } = await sb.from('account_notes')
      .select('id, account_id, author_id, rep_id, text, created_at, updated_at')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });
    if(error){ nw.innerHTML = '<div class="muted">Could not load notes.</div>'; ui.err(error); return; }
    const notes = data || [];
    if(!notes.length){ nw.innerHTML = '<div class="muted">No notes yet.</div>'; return; }
    const me = (await sb.auth.getUser()).data.user;
    const isAdmin = auth.isAdmin();
    const profileById = {}; (cache.reps||[]).forEach(p => profileById[p.id] = p);
    nw.innerHTML = notes.map(n => {
      const ageMs = Date.now() - new Date(n.created_at).getTime();
      const isMine = me && n.author_id === me.id;
      const withinWindow = ageMs < 24*60*60*1000;
      const canEdit = isAdmin || (isMine && withinWindow);
      const prof = profileById[n.author_id];
      const author = prof?.name || prof?.email || (n.author_id ? 'Unknown user' : 'Legacy note');
      const when = new Date(n.created_at).toLocaleString();
      const edited = (new Date(n.updated_at).getTime() - new Date(n.created_at).getTime() > 5000)
        ? ` · edited ${new Date(n.updated_at).toLocaleString()}` : '';
      let statusBadge = '';
      if(isMine && withinWindow){
        const hrsLeft = Math.max(0, 24 - ageMs/3600000);
        statusBadge = ` <span class="badge warn">${hrsLeft.toFixed(1)}h left to edit</span>`;
      } else if(isMine && !withinWindow){
        statusBadge = ` <span class="badge">🔒 locked</span>`;
      } else if(isAdmin && !isMine){
        statusBadge = ` <span class="badge info">admin override</span>`;
      }
      const safeText = esc(n.text).replace(/\n/g,'<br>');
      const editBtn = canEdit
        ? `<button class="icon-btn ghost" onclick="accounts.editNote('${n.id}','${accountId}')">Edit</button>` : '';
      const delBtn  = canEdit
        ? `<button class="icon-btn danger" onclick="accounts.deleteNote('${n.id}','${accountId}')">✕</button>` : '';
      return `<div class="list-item">
        <div class="grow">
          <div>${safeText}</div>
          <div class="meta">${esc(author)} · ${esc(when)}${edited}${statusBadge}</div>
        </div>
        ${editBtn}${delBtn}
      </div>`;
    }).join('');
  },
  async addNote(accountId){
    const text = (document.getElementById('note-text').value||'').trim();
    if(!text) return;
    const userId = (await sb.auth.getUser()).data.user.id;
    const r = await sb.from('account_notes').insert({
      account_id: accountId,
      text,
      author_id: userId,
      rep_id: auth.repId() || null
    });
    if(r.error){ ui.err(r.error); return; }
    document.getElementById('note-text').value = '';
    accounts.renderNotes(accountId);
    ui.toast('Note saved.');
  },
  async editNote(noteId, accountId){
    /* fetch the current text first so prompt is prefilled */
    const cur = await sb.from('account_notes').select('text').eq('id', noteId).single();
    if(cur.error){ ui.err(cur.error); return; }
    const newText = prompt('Edit note:', cur.data.text);
    if(newText === null) return;
    if(!newText.trim()){ ui.toast('Note cannot be empty'); return; }
    const r = await sb.from('account_notes')
      .update({ text: newText.trim(), updated_at: new Date().toISOString() })
      .eq('id', noteId);
    if(r.error){
      const msg = /row-level security|permission/i.test(r.error.message)
        ? 'Cannot edit this note — past the 24-hour window or not your note.'
        : r.error.message;
      ui.err({ message: msg });
      return;
    }
    accounts.renderNotes(accountId);
  },
  async deleteNote(noteId, accountId){
    if(!confirm('Delete this note? This cannot be undone.')) return;
    const r = await sb.from('account_notes').delete().eq('id', noteId).select();
    if(r.error){
      const msg = /row-level security|permission/i.test(r.error.message)
        ? 'Cannot delete this note — past the 24-hour window or not your note.'
        : r.error.message;
      ui.err({ message: msg });
      return;
    }
    /* Supabase returns [] with no error when RLS silently blocks (past 24h window
       or not your note). Surface that instead of pretending it worked. */
    if(!r.data || r.data.length === 0){
      ui.err({ message: 'Cannot delete this note — past the 24-hour window or not your note.' });
      return;
    }
    accounts.renderNotes(accountId);
  },
  /* Toggle called from the "billing same as business" checkbox.
     When checked: copy business address fields into billing, then
     visually disable billing fields so admin knows they mirror.
     When unchecked: re-enable billing fields for independent editing. */
  toggleBillingSame(checked, fromUserClick){
    /* Called from two places:
        1. On modal OPEN (visual only — do NOT touch fields; the saved
           values are already loaded and must be preserved verbatim).
        2. On user CLICK of the checkbox (fromUserClick=true). Auto-
           populates the empty side from the filled side, bidirectionally:
             · business filled, billing empty  → copy business → billing
             · billing filled, business empty  → copy billing → business
             · both filled but differ           → confirm before overwriting
                                                  billing with business
             · both empty OR both filled same  → no-op
       Both blocks stay editable after the copy. */
    const block = document.getElementById('f-billing-block');
    const hint  = document.getElementById('f-billing-hint');
    if(checked){
      if(block) block.style.borderStyle = 'dashed';
      if(hint){
        hint.textContent = 'Marked as same as business. Both blocks stay editable — the checkbox auto-fills the empty side when you click it.';
        hint.style.display = '';
      }
    } else {
      if(block) block.style.borderStyle = '';
      if(hint){ hint.textContent = ''; hint.style.display = 'none'; }
    }
    if(!checked || !fromUserClick) return;

    /* --- auto-populate logic --- */
    const g = id => (document.getElementById(id)?.value || '').trim();
    const biz = { street:g('f-b-street'), suite:g('f-b-suite'), city:g('f-b-city'), state:g('f-b-state'), zip:g('f-b-zip') };
    const bil = { street:g('f-l-street'), suite:g('f-l-suite'), city:g('f-l-city'), state:g('f-l-state'), zip:g('f-l-zip') };
    const hasContent = a => !!(a.street || a.city || a.state || a.zip);
    const equal = (a,b) => a.street===b.street && a.suite===b.suite && a.city===b.city && a.state===b.state && a.zip===b.zip;
    const setVal = (id, v) => { const el = document.getElementById(id); if(el) el.value = v; };
    const copy = (from, prefix) => {
      setVal(`f-${prefix}-street`, from.street);
      setVal(`f-${prefix}-suite`,  from.suite);
      setVal(`f-${prefix}-city`,   from.city);
      setVal(`f-${prefix}-state`,  from.state);
      setVal(`f-${prefix}-zip`,    from.zip);
    };
    const bizHas = hasContent(biz);
    const bilHas = hasContent(bil);
    if(bizHas && !bilHas){
      copy(biz, 'l');                     /* business → billing */
    } else if(bilHas && !bizHas){
      copy(bil, 'b');                     /* billing → business */
    } else if(bizHas && bilHas && !equal(biz, bil)){
      /* Both sides filled with different data — confirm before overwriting.
         Direction: business wins (per Dan: "shipping wins and ask next"). */
      const ok = confirm('The business and billing addresses are different.\n\nOverwrite the BILLING address with the business address?\n\nOK — replace billing with business\nCancel — leave both as-is (checkbox stays checked)');
      if(ok) copy(biz, 'l');
    }
    /* both empty OR both filled and equal: no-op */
  },
  async save(id, isNew, bypassDupeCheck){
    const get = i => document.getElementById(i).value;
    /* Auto-save may have created the account row before Save was clicked.
       The Save button's onclick args (id='', isNew=true) are baked into
       the HTML at modal-render time and go stale the moment auto-save
       runs the first INSERT. Resolve the live id/isNew from
       accounts._currentAccountId so the dupe check correctly excludes
       the row that auto-save just created (otherwise the form matches
       itself and fires a spurious "possible duplicate" warning), and so
       Save does an UPDATE rather than a second INSERT.
       pushNewAccountToShopify is a separate flag — even after isNew
       goes false (because the auto-save row exists), the Shopify
       push_account branch below is gated on isNew. Without this flag,
       auto-saved new accounts never reached Shopify, failing the first
       order push for that account with "customer not found". */
    let pushNewAccountToShopify = isNew;
    if(!id && accounts._currentAccountId){
      id = accounts._currentAccountId;
      isNew = false;
      /* If the current open-modal session's auto-save was the one that
         created this row, treat the explicit Save as the moment to
         push to Shopify (same semantics as a true new-account save). */
      if(accounts._autoSaveState?.createdByAutoSave){
        pushNewAccountToShopify = true;
      }
    }
    /* Preflight: if a rep is creating a NEW account and they have no rep_id
       assigned on their profile, the RLS policy will reject the insert with
       a cryptic "new row violates row-level security policy" error. Block
       here with a message they can actually act on. Admins can create
       accounts freely (RLS admin-all bypasses this). */
    if(isNew && !auth.isAdmin() && !auth.repId()){
      alert("Your profile doesn't have a Rep ID assigned yet, so you can't create accounts.\n\nAsk your admin to open the Reps tab → Edit your profile → set a Rep ID → Save. Then sign out and back in.");
      return;
    }

    /* Pre-save duplicate check — catches cases like ORD-1037 where a
       misspelled "Opthalmology" sat on ACC-0107 while the correct spelling
       on ACC-0203 had the real email. If any existing account matches on
       name+city, email, or street+city, show a confirm modal before the
       insert/update. User can bail out, open the match, or override. */
    if(!bypassDupeCheck){
      const candidates = await accounts._findDuplicateCandidates(id);
      if(candidates && candidates.length){
        accounts._showDupeConfirm(candidates, id, isNew);
        return;
      }
    }

    /* Pre-save email check — if the email field is empty, warn before
       saving. ACC-0107 silently went to Shopify with no email, which
       then meant invoices couldn't ever be sent to that customer.
       Shopify invoices require an email. Admin can override if the
       account genuinely doesn't have one yet (prospect, lead, etc). */
    const emailValue = (document.getElementById('f-em')?.value || '').trim();
    if(!emailValue && !bypassDupeCheck){
      const proceed = confirm(
        'This account has no email on file.\n\n' +
        'Shopify cannot send invoices to a customer without an email, so any order you push for this account will fail at invoice time.\n\n' +
        'OK — save without an email anyway\nCancel — go back and add one'
      );
      if(!proceed) return;
    }
    const same = document.getElementById('f-billing-same').checked;
    /* Whatever's in the fields is what gets saved. The auto-populate happens
       at CHECKBOX-CLICK time (see toggleBillingSame), so by the time we get
       here the fields already reflect the user's chosen state. No save-time
       override — that would silently wipe any post-check billing edits. */
    const bStreet = get('f-b-street').trim();
    const bSuite  = (document.getElementById('f-b-suite')?.value || '').trim();
    const bCity   = get('f-b-city').trim();
    const bState  = get('f-b-state').trim();
    const bZip    = get('f-b-zip').trim();
    const lStreet = get('f-l-street').trim();
    const lSuite  = (document.getElementById('f-l-suite')?.value || '').trim();
    const lCity   = get('f-l-city').trim();
    const lState  = get('f-l-state').trim();
    const lZip    = get('f-l-zip').trim();
    /* Concatenate into legacy single-line address columns so anything
       reading those (invoice, dashboard summary, etc.) still works
       during the transition. Format: "street[, suite], city, state zip" */
    const joinAddr = (s, su, c, st, z) => [
      [s, su].filter(Boolean).join(', '),
      [c, st].filter(Boolean).join(', '),
      z
    ].filter(Boolean).join(', ');
    const businessAddressLine = joinAddr(bStreet, bSuite, bCity, bState, bZip);
    const billingAddressLine  = joinAddr(lStreet, lSuite, lCity, lState, lZip);
    const payload = {
      business_name:get('f-bn'), type:get('f-type'), billing_name:get('f-rn'),
      email:get('f-em'),
      business_street: bStreet, business_suite: bSuite, business_city: bCity, business_state: bState, business_zip: bZip,
      billing_street: lStreet, billing_suite: lSuite, billing_city: lCity, billing_state: lState, billing_zip: lZip,
      billing_same_as_business: same,
      business_address: businessAddressLine, billing_address: billingAddressLine,
      cell:get('f-cell'), business_phone:get('f-bp'),
      website: accounts._normalizeWebsite(document.getElementById('f-web')?.value),
      sales_tax_license:get('f-stl'), sales_tax_state:get('f-sts'),
      tax_exempt: document.getElementById('f-exempt').checked,
      opt_in:get('f-opt')==='true', rep_id: (get('f-rep').trim() || auth.repId() || null)
    };
    let q;
    if(isNew){
      payload.created_by = (await sb.auth.getUser()).data.user.id;
      q = await sb.from('accounts').insert(payload).select().single();
    } else {
      q = await sb.from('accounts').update(payload).eq('id', id).select().single();
    }
    /* Graceful fallback: if the DB doesn't have the new structured
       columns yet (Dan hasn't run the address SQL migration), retry
       with a legacy-only payload so the save still succeeds. */
    if(q.error && /business_street|business_suite|billing_street|billing_suite|billing_same_as_business|billing_city|billing_state|billing_zip|business_city|business_state|business_zip|website/.test(q.error.message||'')){
      const {
        business_street, business_suite, business_city, business_state, business_zip,
        billing_street, billing_suite, billing_city, billing_state, billing_zip,
        billing_same_as_business, website,
        ...legacyPayload
      } = payload;
      /* void the destructured vars so the linter doesn't complain */
      void business_street; void business_city; void business_state; void business_zip;
      void billing_street; void billing_city; void billing_state; void billing_zip;
      void billing_same_as_business; void website;
      if(isNew){
        q = await sb.from('accounts').insert(legacyPayload).select().single();
      } else {
        q = await sb.from('accounts').update(legacyPayload).eq('id', id).select().single();
      }
      if(!q.error){
        ui.toast('Saved (structured address migration not yet run — using legacy columns).');
      }
    }
    if(q.error){ ui.err(q.error); return; }
    /* Harvest every contact row in the modal — any dirty/new rows that
     the rep didn't explicitly Save individually get committed now.
     Runs BEFORE Shopify sync and modal close so the DOM is still around
     to read. Failures inside log-only; they don't block the account
     save or downstream Shopify push. */
    try { await accounts._saveAllContactRows(q.data.id); }
    catch(e){ console.warn('[accounts.save] contact bulk save failed', e); }

    /* If Shopify integration is live AND the current rep is NOT in test mode,
       mirror the account as a Shopify customer. Test-mode reps must never
       create real Shopify customers (matches the order-push gate). */
    const inTestMode = !!(cache.me && cache.me.test_mode && cache.me.role !== 'admin');
    if(pushNewAccountToShopify && shopify.mode() === 'live' && !inTestMode){
      try { await shopify.call('push_account', { account_id: q.data.id }); }
      catch(e){ console.warn('shopify push_account failed:', e); }
    }
    /* On UPDATE (not a new push), if the account has a shopify_customer_id,
       push the updated fields so Shopify stays in sync. Fixes the class of
       bug where adding an email to an existing account never reached
       Shopify. */
    else if(!pushNewAccountToShopify && shopify.mode() === 'live' && !inTestMode && q.data.shopify_customer_id){
      try { await shopify.call('update_account', { account_id: q.data.id }); }
      catch(e){ console.warn('shopify update_account failed:', e); }
    }
    if(accounts._autoSaveState) accounts._autoSaveState.dirtySinceSync = false; /* Save just synced Shopify */
    ui.closeModal(); ui.toast(pushNewAccountToShopify?'Account created':'Saved'); accounts.render(); dashboard.render();
  },
  async remove(id){
    /* Look up whether this account is linked to a Shopify customer so we can
       warn the admin about the orphan risk before they delete. */
    const linkCheck = await sb.from('accounts').select('shopify_customer_id').eq('id', id).maybeSingle();
    const isLinked = !!linkCheck.data?.shopify_customer_id;
    const warning = isLinked
      ? 'Delete this account?\n\nOrders keep their reference, but the linked Shopify customer record is NOT deleted — it stays in Shopify with its order history. If a rep later re-creates an account with the same email, a duplicate Shopify customer will be created unless the CRM already dedupes on email.'
      : 'Delete this account? Orders will keep their reference.';
    if(!confirm(warning)) return;
    /* .select() so we can see which rows Supabase actually deleted.
       If RLS silently blocks the delete, it returns [] (no error, no rows).
       Without this check we'd falsely tell the user "Deleted" while the
       account is still there. */
    const r = await sb.from('accounts').delete().eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    if(!r.data || r.data.length === 0){
      alert(
        "Delete did not go through. Nothing was removed.\n\n" +
        "Most likely cause: your account isn't recognized as admin by " +
        "the database (role must be 'admin' and not disabled), so the " +
        "row-level security policy blocked the delete silently.\n\n" +
        "Fix: open the Reps tab → find yourself → confirm Role = admin " +
        "and Disabled is unchecked. Then sign out and back in and try again."
      );
      return;
    }
    ui.closeModal(); ui.toast('Deleted'); accounts.render();
  },
  /* Clears the stored Shopify customer ID on an account.
     Use when Shopify returns "Record is invalid" because the customer
     was deleted/merged in Shopify. Next order pushes via email path. */
  async resetShopifyLink(id){
    if(!confirm('Reset Shopify customer link for this account?\n\nThe next order for this account will create a fresh Shopify customer via the email path. Existing Shopify orders for this account are not affected.')) return;
    const r = await sb.from('accounts').update({ shopify_customer_id: null }).eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    if(!r.data || r.data.length === 0){ alert('Reset did not go through — check your admin role.'); return; }
    ui.toast('Shopify link reset. Next order will create a fresh customer.');
    /* Refresh the modal by re-opening the account edit */
    ui.closeModal();
    accounts.open(id);
  },

  /* ==================== EXCEL IMPORT ==================== */
  /* Bulk-import accounts from a spreadsheet. Flow: file pick → column mapping
     (auto-guessed) → preview + validation → confirm insert. Reps' uploads are
     always tagged with their own rep_id (RLS ensures other reps can't see).
     Admin uploads may use per-row Rep IDs from a mapped column. */

  CRM_FIELDS: [
    { key: 'business_name',    label: 'Business name',         aliases: ['business name','business','company','company name','account','account name','name of business','practice','practice name','practice name / dba','dba','clinic','clinic name','office','office name','facility','facility name','establishment','organization','provider','provider name','medspa','med spa','spa','spa name','location','location name','name'] },
    { key: 'type',             label: 'Account type',          aliases: ['account type','type','category','specialty','specialization'] },
    { key: 'billing_name',     label: 'Billing responsible person', aliases: ['billing responsible person','billing contact','contact','contact name','primary contact','point of contact','poc','billing name','owner','owner name','responsible','manager','physician','physician name','doctor','doctor name','dr','dr.','md','provider contact','attention'] },
    { key: 'email',            label: 'Account email',         aliases: ['email','e-mail','email address','contact email','account email','primary email'] },
    { key: 'cell',             label: 'Cell phone',            aliases: ['cell','mobile','cell phone','mobile phone','cell number','mobile number'] },
    { key: 'business_phone',   label: 'Business phone',        aliases: ['phone','business phone','office','office phone','work phone','telephone','tel','main phone','main line','contact phone','phone number'] },
    { key: 'website',          label: 'Website',               aliases: ['website','url','web','www','homepage','site','web site'] },
    { key: 'business_street',  label: 'Street address',        aliases: ['street','street address','address','address 1','address line 1','addr','addr 1','full address','mailing address'] },
    { key: 'business_suite',   label: 'Suite / Apt / Unit',    aliases: ['suite','ste','apt','apartment','unit','address 2','address line 2','addr 2','floor'] },
    { key: 'business_city',    label: 'City',                  aliases: ['city','town','municipality'] },
    { key: 'business_state',   label: 'State',                 aliases: ['state','province','region','st'] },
    { key: 'business_zip',     label: 'ZIP',                   aliases: ['zip','zip code','postal code','postal','postcode','zipcode'] },
    { key: 'sales_tax_license',label: 'Sales tax license #',   aliases: ['sales tax license','tax license','license number','license #','stl','resale certificate','resale number'] },
    { key: 'sales_tax_state',  label: 'License state',         aliases: ['license state','tax state','resale state'] },
    { key: 'rep_id',           label: 'Rep ID',                aliases: ['rep','rep id','sales rep','rep #','assigned rep','territory rep','representative'] },
    { key: 'notes',            label: 'Notes / Call log',      aliases: ['notes','note','comments','comment','remarks','description','call log','visit log','call notes','visit notes','history','details'] },
  ],

  async openImport(){
    if(!auth.isAdmin() && !auth.repId()){
      alert("Your profile doesn't have a Rep ID yet — you need one to import accounts. Ask your admin.");
      return;
    }
    ui.modal(`
      <h3>📤 Import accounts from Excel</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">
        Upload an .xlsx, .xls, or .csv file with your accounts. You'll be able to
        map its columns to the CRM's fields before anything is imported.
        Duplicates (same name, same email, or same street address) are skipped automatically.
        Blank fields on a matching account are filled in from the sheet; existing values are never overwritten.
      </p>
      <div>
        <label>Spreadsheet file</label>
        <input id="imp-file" type="file" accept=".xlsx,.xls,.csv,.ods" onchange="accounts._importParse()"/>
      </div>
      <div id="imp-status" class="muted" style="font-size:12px;margin-top:8px"></div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
  },

  async _importLoadXLSX(){
    if(window.XLSX) return;
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('Failed to load spreadsheet parser. Check your internet connection.'));
      document.head.appendChild(s);
    });
  },

  async _importParse(){
    const file = document.getElementById('imp-file')?.files?.[0];
    if(!file) return;
    const statusEl = document.getElementById('imp-status');
    statusEl.textContent = 'Loading parser…';
    try { await accounts._importLoadXLSX(); }
    catch(e){ statusEl.textContent = e.message; return; }
    statusEl.textContent = 'Reading file…';
    const buf = await file.arrayBuffer();
    let wb;
    try { wb = window.XLSX.read(buf, { type: 'array' }); }
    catch(e){ statusEl.textContent = 'Could not read the file: ' + e.message; return; }
    /* Preview every sheet so we can show row counts in the picker. Skip
       sheets that are empty (no data rows) so they don't appear as choices. */
    const sheets = wb.SheetNames.map(name => {
      const ws = wb.Sheets[name];
      const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
      const nonEmpty = rows.filter(r => r.some(v => String(v || '').trim() !== ''));
      return { name, rows: nonEmpty };
    }).filter(s => s.rows.length >= 2);
    if(!sheets.length){
      statusEl.textContent = 'No sheet in that file has any data rows.';
      return;
    }
    accounts._importState = { workbookSheets: sheets, filename: file.name };
    /* Single sheet — skip the picker step. Multiple sheets — show picker. */
    if(sheets.length === 1){
      accounts._importPickSheet(0);
    } else {
      accounts._importShowSheetPicker();
    }
  },

  _importShowSheetPicker(){
    const { workbookSheets, filename } = accounts._importState;
    const rows = workbookSheets.map((s, i) => `
      <tr>
        <td style="padding:8px 10px"><input type="radio" name="imp-sheet" value="${i}" ${i===0?'checked':''}/></td>
        <td style="padding:8px 10px;font-weight:600">${esc(s.name)}</td>
        <td style="padding:8px 10px;font-size:12px;color:var(--muted)">${s.rows.length - 1} data row${s.rows.length - 1 === 1 ? '' : 's'}, ${s.rows[0].length} column${s.rows[0].length === 1 ? '' : 's'}</td>
      </tr>`).join('');
    ui.modal(`
      <h3>Step 1.5: pick a sheet</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">
        <b>${esc(filename)}</b> has ${workbookSheets.length} sheets with data.
        Pick the one that contains your accounts.
      </p>
      <div style="border:1px solid var(--line);border-radius:6px;max-height:280px;overflow:auto">
        <table style="width:100%;border-collapse:collapse;font-size:13px">
          <thead style="position:sticky;top:0;background:var(--panel-2)">
            <tr>
              <th style="padding:6px 10px;text-align:left"></th>
              <th style="padding:6px 10px;text-align:left">Sheet name</th>
              <th style="padding:6px 10px;text-align:left">Contents</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="muted" style="font-size:11px;margin-top:8px">
        Importing accounts from multiple sheets at once isn't supported —
        combine them into a single sheet first (or import each one separately).
      </p>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn ghost" onclick="accounts.openImport()">← Back</button>
        <div class="grow"></div>
        <button class="icon-btn primary" onclick="accounts._importPickSheetFromRadio()">Next →</button>
      </div>
    `);
  },

  _importPickSheetFromRadio(){
    const picked = document.querySelector('input[name="imp-sheet"]:checked');
    if(!picked) return;
    accounts._importPickSheet(parseInt(picked.value, 10));
  },

  _importPickSheet(sheetIndex){
    const s = accounts._importState.workbookSheets[sheetIndex];
    if(!s) return;
    const headers = s.rows[0].map(h => String(h || '').trim());
    const dataRows = s.rows.slice(1);
    accounts._importState.headers = headers;
    accounts._importState.rows = dataRows;
    accounts._importState.sheetName = s.name;
    accounts._importShowMapping();
  },

  _importGuessMapping(){
    const { headers } = accounts._importState;
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const normHeaders = headers.map(norm);
    const mapping = {};
    const usedIdxs = new Set();

    /* Pass 1 — exact match (highest confidence). One header can only
       claim one CRM field. */
    for(const field of accounts.CRM_FIELDS){
      for(const alias of field.aliases){
        const na = norm(alias);
        const idx = normHeaders.findIndex((nh, i) => nh === na && !usedIdxs.has(i));
        if(idx !== -1){
          mapping[field.key] = idx;
          usedIdxs.add(idx);
          break;
        }
      }
    }
    /* Pass 2 — substring fallback. Catches headers like "Practice Name /
       DBA", "Phone Number", "Contact Person" that don't exactly match any
       alias. Only aliases 4+ chars qualify (avoids "st" matching "state"
       being too eager). Sort aliases longest-first so the most specific
       alias wins per field. */
    /* Email goes first in this pass: a header like "Email / Contact Method"
       must map to Account email rather than be claimed by the billing-
       contact alias "contact". */
    const pass2Fields = [...accounts.CRM_FIELDS].sort((a, b) => (b.key === 'email') - (a.key === 'email'));
    for(const field of pass2Fields){
      if(mapping[field.key] !== undefined) continue;
      const sortedAliases = [...field.aliases].sort((a, b) => b.length - a.length);
      for(const alias of sortedAliases){
        const na = norm(alias);
        if(na.length < 4) continue;
        const idx = normHeaders.findIndex((nh, i) => nh.includes(na) && !usedIdxs.has(i));
        if(idx !== -1){
          mapping[field.key] = idx;
          usedIdxs.add(idx);
          break;
        }
      }
    }
    /* Diagnostic — log what we matched vs missed so a rep who's confused
       can share console output without me having to guess. */
    try {
      console.log('[import] Headers:', headers);
      console.log('[import] Auto-mapped:', Object.fromEntries(
        Object.entries(mapping).map(([k, v]) => [k, headers[v]])
      ));
      console.log('[import] Not matched:', accounts.CRM_FIELDS
        .filter(f => mapping[f.key] === undefined).map(f => f.key));
    } catch(_){}
    return mapping;
  },

  _importShowMapping(){
    const { headers, rows, filename, sheetName, workbookSheets } = accounts._importState;
    const guess = accounts._importGuessMapping();
    accounts._importState.mapping = { ...guess };
    const sheetLabel = sheetName ? ` · sheet: <b>${esc(sheetName)}</b>` : '';
    const backAction = (workbookSheets && workbookSheets.length > 1) ? 'accounts._importShowSheetPicker()' : 'accounts.openImport()';
    const rowsHtml = accounts.CRM_FIELDS.map(f => {
      const current = guess[f.key];
      const opts = headers.map((h, i) =>
        `<option value="${i}" ${current===i?'selected':''}>${esc(h||'(column '+(i+1)+')')}</option>`
      ).join('');
      return `<tr>
        <td style="padding:6px 8px;font-weight:600;color:var(--ink)">${esc(f.label)}</td>
        <td style="padding:6px 8px">
          <select data-imp-field="${esc(f.key)}" onchange="accounts._importUpdateMap('${esc(f.key)}', this.value)" style="width:100%;padding:4px 6px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:4px">
            <option value="">— not in sheet —</option>
            ${opts}
          </select>
        </td>
      </tr>`;
    }).join('');
    ui.modal(`
      <h3>Step 2: map columns</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">
        <b>${esc(filename)}</b>${sheetLabel} — ${rows.length} data row${rows.length===1?'':'s'} found.
        I auto-matched the columns I could recognize. Adjust anything that's wrong.
      </p>
      <p class="muted" style="font-size:12px;margin:0 0 12px">
        Any column left as "not in sheet" will be blank in the imported accounts —
        except <b>Suite/City/State/ZIP</b>, which are auto-split from the Street
        address if it looks like a full address string.
      </p>
      <div style="max-height:340px;overflow:auto;border:1px solid var(--line);border-radius:6px">
        <table style="width:100%;border-collapse:collapse;font-size:13px">
          <thead style="position:sticky;top:0;background:var(--panel-2)">
            <tr><th style="padding:6px 8px;text-align:left">CRM field</th><th style="padding:6px 8px;text-align:left">Column in your spreadsheet</th></tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn ghost" onclick="${backAction}">← Back</button>
        <div class="grow"></div>
        <button class="icon-btn primary" onclick="accounts._importShowPreview()">Preview →</button>
      </div>
    `);
  },

  _importUpdateMap(field, value){
    accounts._importState.mapping[field] = value === '' ? undefined : parseInt(value, 10);
  },

  /* --- Value extraction helpers --- */
  _EMAIL_RE: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  _PHONE_RE: /(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})/,
  _SUITE_RE: /[,\s]+(?:ste|suite|apt|apartment|unit|#)\s*([\w-]+)\s*$/i,

  _extractEmail(v){
    const s = String(v || '').trim();
    if(accounts._EMAIL_RE.test(s)) return s.toLowerCase();
    /* Cell with extra text ("a@x.com / b@x.com", "Email: a@x.com") — take
       the first address. Text with no address ("Online Contact Form") gives ''. */
    const m = s.match(/[^\s@,;\/()<>:]+@[^\s@,;\/()<>]+\.[A-Za-z]{2,}/);
    return m ? m[0].toLowerCase() : '';
  },
  _extractPhone(v){
    const m = String(v || '').match(accounts._PHONE_RE);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  },
  _splitStreetSuite(street){
    const s = String(street || '').trim();
    const m = s.match(accounts._SUITE_RE);
    if(!m) return { street: s, suite: '' };
    return { street: s.slice(0, m.index).replace(/,\s*$/, '').trim(), suite: m[0].replace(/^[,\s]+/, '').trim() };
  },
  _tryAutoSplitAddress(raw){
    /* Delegates to _parseUsAddress so Excel import and manual-paste share
       one parser. Returns null if state+zip couldn't be identified. */
    return accounts._parseUsAddress(raw);
  },

  /* --- Duplicate-matching helpers (shared by the import preview) --- */
  /* "Englewood, CO 80113" -> {city, state, zip}. Without a ZIP the state
     must follow a comma and be upper-case ("Englewood, CO") so a plain
     city like "Santa Fe" is left alone. Returns null if not combined. */
  _splitCityStateZip(v){
    const s = String(v || '').trim();
    let m = s.match(/^(.+?)[,\s]+([A-Za-z]{2})[,\s]+(\d{5}(?:-\d{4})?)$/);
    if(m) return { city: m[1].replace(/,\s*$/, '').trim(), state: m[2].toUpperCase(), zip: m[3] };
    m = s.match(/^(.+?),\s*([A-Z]{2})$/);
    if(m) return { city: m[1].trim(), state: m[2], zip: '' };
    return null;
  },
  /* Same name normalization as _findDuplicateCandidates. */
  _dupNormName(s){
    return String(s || '')
      .toLowerCase().trim()
      .replace(/\s+/g, ' ')
      .replace(/[,.]/g, '')
      .replace(/opthalmology/g, 'ophthalmology')
      .replace(/opthal/g, 'ophthal')
      .replace(/\b(llc|inc|corp|co|ltd|pllc|pc)\b\.?$/g, '').trim();
  },
  _dupNormCity(s){
    const csz = accounts._splitCityStateZip(s);
    return String(csz ? csz.city : (s || '')).toLowerCase().replace(/\s+/g, ' ').trim();
  },
  _dupNormStreet(s){
    return String(s || '').toLowerCase().replace(/[,.]/g, '').replace(/\s+/g, ' ').trim();
  },
  _dupNormSuite(s){
    return String(s || '').toLowerCase()
      .replace(/\b(suite|ste|apt|apartment|unit|floor|fl)\b/g, '')
      .replace(/[^a-z0-9]/g, '');
  },

  /* --- Fill-in helpers: which blank fields on an existing account can be
     filled from a matching spreadsheet row --- */
  _FILL_LABELS: { billing_name: 'contact person', email: 'email', cell: 'cell', business_phone: 'business phone', website: 'website', business_suite: 'suite', business_state: 'state', business_zip: 'ZIP' },
  _importFillFields(p, ex){
    const blank = v => v === null || v === undefined || String(v).trim() === '';
    const out = {};
    for(const k of ['billing_name', 'email', 'cell', 'business_phone', 'website']){
      if(blank(ex[k]) && !blank(p[k])) out[k] = p[k];
    }
    /* Address parts only when the row is clearly the same location, so a
       second office of the same business doesn't donate its suite or ZIP. */
    const exSplit = accounts._splitStreetSuite(ex.business_street);
    const pStreet = accounts._dupNormStreet(p.business_street);
    const sameStreet = !!pStreet && pStreet === accounts._dupNormStreet(exSplit.street);
    const pCity = accounts._dupNormCity(p.business_city);
    const sameCity = !!pCity && pCity === accounts._dupNormCity(ex.business_city);
    /* If the account's city field still holds "City, ST 12345", leave state/ZIP alone. */
    const cityIsCombined = !!accounts._splitCityStateZip(ex.business_city);
    if(sameStreet && sameCity && blank(ex.business_suite) && !exSplit.suite && !blank(p.business_suite)) out.business_suite = p.business_suite;
    if(sameCity && !cityIsCombined && blank(ex.business_state) && !blank(p.business_state)) out.business_state = p.business_state;
    if(sameStreet && sameCity && !cityIsCombined && blank(ex.business_zip) && !blank(p.business_zip)) out.business_zip = p.business_zip;
    return out;
  },

  _importParseRow(row){
    const { mapping } = accounts._importState;
    const cell = (k) => (mapping[k] !== undefined ? String(row[mapping[k]] ?? '').trim() : '');
    const out = {
      business_name: cell('business_name'),
      type: cell('type') || 'Medical Spa',
      billing_name: cell('billing_name'),
      email: accounts._extractEmail(cell('email')),
      cell: accounts._extractPhone(cell('cell')),
      business_phone: accounts._extractPhone(cell('business_phone')),
      website: accounts._normalizeWebsite(cell('website')),
      business_street: cell('business_street'),
      business_suite: cell('business_suite'),
      business_city: cell('business_city'),
      business_state: (cell('business_state') || '').toUpperCase(),
      business_zip: cell('business_zip'),
      sales_tax_license: cell('sales_tax_license'),
      sales_tax_state: (cell('sales_tax_state') || '').toUpperCase(),
      rep_id: cell('rep_id'),
      notes: cell('notes'),
    };
    /* Combined "City, ST 12345" sitting in the city column (e.g. a sheet
       with one "City, State, Zip" header) — split it so state and ZIP land
       in their own fields and duplicate matching compares a clean city. */
    if(out.business_city && !out.business_state && !out.business_zip){
      const csz = accounts._splitCityStateZip(out.business_city);
      if(csz){
        out.business_city = csz.city;
        out.business_state = csz.state;
        out.business_zip = csz.zip;
      }
    }
    /* Auto-split full address string if street looks like one and city/state/zip are empty */
    if(out.business_street && !out.business_city && !out.business_state && !out.business_zip){
      const split = accounts._tryAutoSplitAddress(out.business_street);
      if(split){
        out.business_street = split.street;
        out.business_suite = out.business_suite || split.suite;
        out.business_city = split.city;
        out.business_state = split.state;
        out.business_zip = split.zip;
      }
    }
    /* Suite auto-detect from trailing suite text in the street */
    if(out.business_street && !out.business_suite){
      const ss = accounts._splitStreetSuite(out.business_street);
      if(ss.suite){ out.business_street = ss.street; out.business_suite = ss.suite; }
    }
    /* Defaults */
    out.tax_exempt = true;
    out.billing_same_as_business = true;
    out.billing_street = out.business_street;
    out.billing_suite = out.business_suite;
    out.billing_city = out.business_city;
    out.billing_state = out.business_state;
    out.billing_zip = out.business_zip;
    return out;
  },

  async _importShowPreview(){
    const state = accounts._importState;
    /* Parse every row into a normalized account payload */
    const parsed = state.rows.map(r => accounts._importParseRow(r));
    /* Fetch existing accounts for duplicate check */
    ui.busy(true);
    const existRes = await sb.from('accounts')
      .select('id, account_number, rep_id, business_name, business_city, business_state, business_zip, business_street, business_suite, email, billing_name, cell, business_phone, website')
      .limit(5000);
    ui.busy(false);
    /* If the lookup fails we can't tell what's a duplicate — stop rather
       than letting every row through as "will import". */
    if(existRes.error){ ui.err(existRes.error); return; }
    const existingAccts = (existRes.data || []).map(a => {
      /* Older rows may have the suite still inside the street field. */
      const ss = a.business_suite
        ? { street: a.business_street, suite: a.business_suite }
        : accounts._splitStreetSuite(a.business_street);
      return {
        name: accounts._dupNormName(a.business_name),
        city: accounts._dupNormCity(a.business_city),
        street: accounts._dupNormStreet(ss.street),
        suite: accounts._dupNormSuite(ss.suite),
        email: String(a.email || '').toLowerCase().trim(),
        raw: a,
      };
    });
    const validReps = new Set((cache.repsFull || cache.reps || []).map(r => (r.rep_id || '').toUpperCase()).filter(Boolean));
    const isAdmin = auth.isAdmin();
    const myRepId = auth.repId();

    /* Classify each row: OK / duplicate / error, and finalize rep_id */
    const results = parsed.map((p, i) => {
      const errors = [];
      if(!p.business_name) errors.push('Missing business name');
      const nName = accounts._dupNormName(p.business_name);
      const nCity = accounts._dupNormCity(p.business_city);
      const nStreet = accounts._dupNormStreet(p.business_street);
      const nSuite = accounts._dupNormSuite(p.business_suite);
      const nEmail = String(p.email || '').toLowerCase().trim();
      /* Same rule as the manual pre-save check: same name (+ city when both
         have one), OR same email, OR same street + city. Street matches also
         need the suite to agree when both sides have one, so two practices in
         the same building aren't treated as one account. */
      const dupMatches = existingAccts.filter(a =>
        (nName && a.name && nName === a.name && (!nCity || !a.city || nCity === a.city)) ||
        (nEmail && a.email && nEmail === a.email) ||
        (nStreet && a.street && nStreet === a.street && nCity && a.city && nCity === a.city &&
          (!nSuite || !a.suite || nSuite === a.suite))
      );
      const isDup = dupMatches.length > 0;
      /* Fill-in rule: when the row matches exactly one existing account that
         this user may edit (admin: any account; rep: only their own), copy
         over values for fields that are blank on file. Never overwrites. A
         row matching several accounts is left alone for a human to sort out. */
      let fill = null, ambiguous = false;
      if(dupMatches.length > 1){
        ambiguous = true;
      } else if(dupMatches.length === 1){
        const ex = dupMatches[0].raw;
        const canEdit = isAdmin || (!!myRepId && String(ex.rep_id || '').toUpperCase() === String(myRepId).toUpperCase());
        if(canEdit){
          const fields = accounts._importFillFields(p, ex);
          if(Object.keys(fields).length) fill = { id: ex.id, account_number: ex.account_number, fields };
        }
      }
      /* Rep assignment: reps force self; admin uses sheet value if valid, else self */
      let assigned;
      if(!isAdmin){
        assigned = myRepId;
      } else {
        const wantId = (p.rep_id || '').toUpperCase();
        assigned = (wantId && validReps.has(wantId)) ? wantId : (myRepId || null);
      }
      p.rep_id = assigned;
      return { row: p, index: i, errors, isDup, fill, ambiguous };
    });

    const okCount = results.filter(r => !r.errors.length && !r.isDup).length;
    const dupCount = results.filter(r => r.isDup).length;
    const updCount = results.filter(r => r.fill).length;
    const errCount = results.filter(r => r.errors.length && !r.isDup).length;
    accounts._importState.results = results;

    const previewRows = results.slice(0, 15).map(r => {
      const p = r.row;
      const badge = r.isDup
        ? (r.fill
            ? `<span class="badge ok" title="${esc(r.fill.account_number || '')}">duplicate — will add ${esc(Object.keys(r.fill.fields).map(k => accounts._FILL_LABELS[k] || k).join(', '))}</span>`
            : r.ambiguous
              ? '<span class="badge" style="background:rgba(250,200,80,0.2);color:#7a5200">duplicate — matches several accounts, skip</span>'
              : '<span class="badge" style="background:rgba(250,200,80,0.2);color:#7a5200">duplicate — skip</span>')
        : r.errors.length
          ? `<span class="badge err">${esc(r.errors[0])}</span>`
          : '<span class="badge ok">will import</span>';
      const addr = [p.business_street, p.business_suite].filter(Boolean).join(' ');
      const csz = [p.business_city, p.business_state, p.business_zip].filter(Boolean).join(', ');
      return `<tr>
        <td style="padding:6px 8px">${badge}</td>
        <td style="padding:6px 8px">${esc(p.business_name || '—')}</td>
        <td style="padding:6px 8px;font-size:11px;color:var(--muted)">${esc(addr)}<br/>${esc(csz)}</td>
        <td style="padding:6px 8px;font-size:11px">${esc(p.email || '')}<br/>${esc(p.business_phone || p.cell || '')}</td>
        <td style="padding:6px 8px;font-size:11px">${esc(p.rep_id || '(admin)')}</td>
      </tr>`;
    }).join('');

    ui.modal(`
      <h3>Step 3: preview</h3>
      <div class="row" style="gap:12px;margin:0 0 10px">
        <span class="badge ok">${okCount} will import</span>
        <span class="badge" style="background:rgba(250,200,80,0.2);color:#7a5200">${dupCount - updCount} duplicate${(dupCount - updCount)===1?'':'s'} — skip</span>
        ${updCount ? `<span class="badge ok">${updCount} existing will be updated</span>` : ''}
        ${errCount ? `<span class="badge err">${errCount} error${errCount===1?'':'s'} — skip</span>` : ''}
      </div>
      <p class="muted" style="font-size:12px;margin:0 0 12px">
        First 15 rows shown. All ${results.length} will be processed on confirm.
        Every imported account defaults to <b>tax-exempt</b> with the billing
        address matching the business address.
        Duplicates with blank fields get those blanks filled in from your sheet; nothing already on file is overwritten.
        ${!isAdmin ? `<br/><b>All ${okCount} account${okCount===1?'':'s'} will be assigned to you (Rep ${myRepId}).</b>` : ''}
      </p>
      <div style="max-height:340px;overflow:auto;border:1px solid var(--line);border-radius:6px">
        <table style="width:100%;border-collapse:collapse;font-size:12px">
          <thead style="position:sticky;top:0;background:var(--panel-2)">
            <tr>
              <th style="padding:6px 8px;text-align:left">Status</th>
              <th style="padding:6px 8px;text-align:left">Business</th>
              <th style="padding:6px 8px;text-align:left">Address</th>
              <th style="padding:6px 8px;text-align:left">Contact</th>
              <th style="padding:6px 8px;text-align:left">Rep</th>
            </tr>
          </thead>
          <tbody>${previewRows}</tbody>
        </table>
      </div>
      <div id="imp-status" class="muted" style="font-size:12px;margin-top:8px"></div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn ghost" onclick="accounts._importShowMapping()">← Back</button>
        <div class="grow"></div>
        <button class="icon-btn primary" ${(okCount + updCount)===0?'disabled':''} onclick="accounts._importCommit()">Confirm import (${okCount}${updCount ? ` new, ${updCount} update${updCount===1?'':'s'}` : ''})</button>
      </div>
    `);
  },

  async _importCommit(){
    const results = accounts._importState.results || [];
    /* Build a parallel list of {payload, notes, rep_id} so we can post
       matching notes to account_notes after each account is created. */
    const inserts = results.filter(r => !r.errors.length && !r.isDup).map(r => {
      const p = r.row;
      const { rep_id, notes, ...rest } = p;
      const businessAddressLine = [
        [p.business_street, p.business_suite].filter(Boolean).join(', '),
        [p.business_city, p.business_state].filter(Boolean).join(', '),
        p.business_zip,
      ].filter(Boolean).join(', ');
      return {
        payload: {
          ...rest,
          rep_id,
          business_address: businessAddressLine,
          billing_address: businessAddressLine,
        },
        notes: (notes || '').trim(),
        rep_id,
      };
    });
    const fills = results.filter(r => r.fill).map(r => r.fill);
    if(!inserts.length && !fills.length){ ui.toast('Nothing to import.'); return; }

    const statusEl = document.getElementById('imp-status');
    ui.busy(true);
    const userId = (await sb.auth.getUser()).data.user.id;

    /* Chunk-insert accounts. If a chunk fails, fall back to per-row so one
       bad row doesn't kill the batch. Notes are inserted right after each
       successful account so the account_id / note stay linked. */
    const CHUNK = 25;
    let inserted = 0, failed = 0, notesInserted = 0;
    const failedMsgs = [];
    const insertedIds = [];  /* collect IDs so the post-commit dedupe modal
                                can compare them against the rest of the DB */

    for(let i = 0; i < inserts.length; i += CHUNK){
      const chunk = inserts.slice(i, i + CHUNK);
      const payloads = chunk.map(x => x.payload);
      const { data, error } = await sb.from('accounts').insert(payloads).select('id');

      if(error){
        for(const item of chunk){
          const one = await sb.from('accounts').insert(item.payload).select('id').single();
          if(one.error){
            failed++;
            failedMsgs.push(`${item.payload.business_name}: ${one.error.message}`);
          } else {
            inserted++;
            insertedIds.push(one.data.id);
            if(item.notes){
              const n = await sb.from('account_notes').insert({
                account_id: one.data.id,
                text: item.notes,
                author_id: userId,
                rep_id: item.rep_id || null,
              });
              if(!n.error) notesInserted++;
            }
          }
        }
      } else {
        /* Supabase preserves insert order in the returned .select() rows,
           so we can zip returned ids to our chunk items 1:1. */
        const ids = (data || []).map(d => d.id);
        inserted += ids.length;
        for(const id of ids) insertedIds.push(id);
        const noteRows = chunk
          .map((item, idx) => ({ item, id: ids[idx] }))
          .filter(x => x.item.notes && x.id)
          .map(x => ({
            account_id: x.id,
            text: x.item.notes,
            author_id: userId,
            rep_id: x.item.rep_id || null,
          }));
        if(noteRows.length){
          const n = await sb.from('account_notes').insert(noteRows);
          if(!n.error) notesInserted += noteRows.length;
        }
      }
      if(statusEl) statusEl.textContent = `Imported ${inserted} of ${inserts.length}…`;
    }

    /* Fill blanks on matched existing accounts. Each row is re-read first so
       a field someone filled in since the preview is never overwritten.
       Admins can update any account; reps only their own (also enforced by
       RLS — an update that touches no row is reported as failed). */
    let updated = 0, updFailed = 0;
    const FILL_COLS = 'id, billing_name, email, cell, business_phone, website, business_suite, business_state, business_zip';
    for(const f of fills){
      const cur = await sb.from('accounts').select(FILL_COLS).eq('id', f.id).single();
      if(cur.error || !cur.data){
        updFailed++;
        failedMsgs.push(`${f.account_number || f.id}: ${cur.error ? cur.error.message : 'not found'}`);
        continue;
      }
      const patch = {};
      for(const [k, v] of Object.entries(f.fields)){
        const have = cur.data[k];
        if(have === null || have === undefined || String(have).trim() === '') patch[k] = v;
      }
      if(!Object.keys(patch).length) continue;
      const u = await sb.from('accounts').update(patch).eq('id', f.id).select('id');
      if(u.error || !u.data || !u.data.length){
        updFailed++;
        failedMsgs.push(`${f.account_number || f.id}: ${u.error ? u.error.message : 'update not permitted'}`);
      } else {
        updated++;
      }
      if(statusEl) statusEl.textContent = `Updated ${updated} of ${fills.length} existing…`;
    }

    ui.busy(false);
    const dupCount = results.filter(r => r.isDup && !r.fill).length;
    const errCount = results.filter(r => r.errors.length && !r.isDup).length;
    ui.closeModal();
    let summary = `Imported ${inserted} account${inserted===1?'':'s'}.`;
    if(notesInserted) summary += ` Attached ${notesInserted} note${notesInserted===1?'':'s'} to the Call / visit log.`;
    if(updated) summary += ` Filled in missing details on ${updated} existing account${updated===1?'':'s'}.`;
    if(updFailed) summary += ` ${updFailed} update${updFailed===1?'':'s'} to existing accounts failed.`;
    if(dupCount) summary += ` Skipped ${dupCount} duplicate${dupCount===1?'':'s'}.`;
    if(errCount) summary += ` Skipped ${errCount} with errors.`;
    if(failed) summary += ` ${failed} failed on insert.`;
    ui.toast(summary);
    if(failedMsgs.length) console.warn('Import failures:', failedMsgs);
    accounts.render();
    dashboard.render();

    /* Cross-check just-imported rows against everything else in the DB
       (name + city normalized). If any match an already-existing account,
       show a review modal so the user can pick which to delete. Runs
       even if inserted === 0, in case a within-sheet duplicate slipped
       through the pre-commit filter. */
    if(insertedIds.length > 0){
      try { await accounts._importReviewDuplicates(insertedIds); }
      catch(e){ console.warn('post-import dedupe review failed:', e); }
    }
  },

  /* Post-import dedupe review — scan the newly created accounts against
     the rest of the DB, group by lower(business_name) + lower(business_
     city), and show a modal listing each group so the user can delete
     the copies they don't want. Only groups that include at least one
     just-imported row are shown (existing pre-import duplicates aren't
     surfaced here — those are for a separate Admin cleanup tool if
     needed). */
  async _importReviewDuplicates(newIds){
    const newIdSet = new Set(newIds);
    const r = await sb.from('accounts')
      .select('id, account_number, business_name, business_city, business_state, email, rep_id, created_at');
    if(r.error){ ui.err(r.error); return; }
    const all = r.data || [];
    const norm = s => String(s || '').trim().toLowerCase();

    /* Group by name + city; empty name never groups. */
    const buckets = {};
    for(const a of all){
      const nm = norm(a.business_name);
      if(!nm) continue;
      const key = nm + '|' + norm(a.business_city);
      (buckets[key] = buckets[key] || []).push(a);
    }
    const groups = Object.values(buckets)
      .filter(g => g.length > 1 && g.some(a => newIdSet.has(a.id)))
      .map(g => g.slice().sort((a, b) => String(a.created_at||'').localeCompare(String(b.created_at||''))));

    if(!groups.length) return;

    /* Fetch attached-data counts per candidate so admin can see the
       impact of deleting each row. Cascade will remove orders/notes/
       reminders/contacts — surfacing counts prevents accidental data
       loss. */
    const ids = groups.flat().map(a => a.id);
    const [ordersR, notesR, remindersR, contactsR] = await Promise.all([
      sb.from('orders').select('id, account_id').in('account_id', ids),
      sb.from('account_notes').select('id, account_id').in('account_id', ids),
      sb.from('reminders').select('id, account_id').in('account_id', ids),
      sb.from('account_contacts').select('id, account_id').in('account_id', ids).is('deleted_at', null),
    ]);
    const countBy = arr => {
      const m = {};
      for(const x of (arr.data || [])) m[x.account_id] = (m[x.account_id] || 0) + 1;
      return m;
    };
    const ordersByAcc   = countBy(ordersR);
    const notesByAcc    = countBy(notesR);
    const remindersByAcc = countBy(remindersR);
    const contactsByAcc = countBy(contactsR);

    /* Stash on the module so delete/close handlers can find the current groups. */
    accounts._importDupState = { groups, newIdSet, ordersByAcc, notesByAcc, remindersByAcc, contactsByAcc };
    accounts._renderImportDupModal();
  },

  _renderImportDupModal(){
    const st = accounts._importDupState;
    if(!st) return;
    const { groups, newIdSet, ordersByAcc, notesByAcc, remindersByAcc, contactsByAcc } = st;
    const activeGroups = groups.filter(g => g.length > 1);
    if(!activeGroups.length){
      ui.closeModal();
      ui.toast('All duplicates resolved.');
      return;
    }
    const rowHtml = (a) => {
      const nOrders = ordersByAcc[a.id] || 0;
      const nNotes  = notesByAcc[a.id] || 0;
      const nRem    = remindersByAcc[a.id] || 0;
      const nCont   = contactsByAcc[a.id] || 0;
      const isNew = newIdSet.has(a.id);
      const attached = [];
      if(nOrders) attached.push(`${nOrders} order${nOrders===1?'':'s'}`);
      if(nNotes) attached.push(`${nNotes} note${nNotes===1?'':'s'}`);
      if(nRem) attached.push(`${nRem} reminder${nRem===1?'':'s'}`);
      if(nCont) attached.push(`${nCont} contact${nCont===1?'':'s'}`);
      const dataStr = attached.length ? attached.join(', ') : 'no attached data';
      const dataClass = attached.length ? 'err' : 'ok';
      return `<div style="padding:8px; border-top:1px solid var(--line); display:flex; gap:8px; align-items:center;flex-wrap:wrap">
        <div style="flex:1;min-width:200px">
          <div><b>${esc(a.account_number)}</b>${isNew ? ' <span class="badge warn">just imported</span>' : ' <span class="badge info">existing</span>'}</div>
          <div class="muted" style="font-size:12px">rep ${esc(a.rep_id||'—')} · ${esc(a.email||'no email')} · created ${String(a.created_at||'').slice(0,10)}</div>
          <div class="badge ${dataClass}" style="font-size:11px;margin-top:4px">${esc(dataStr)}</div>
        </div>
        <button class="icon-btn primary" onclick="accounts._openMergePicker('${a.id}')" title="Combine this account's info with another in the group">🔗 Merge into this</button>
        <button class="icon-btn danger" onclick="accounts._importDeleteDup('${a.id}')">Delete this one</button>
      </div>`;
    };
    const isManual = st.mode === 'manual_scan';
    const heading = isManual ? 'Duplicate accounts found' : 'Possible duplicates in your import';
    const intro = isManual
      ? `Scanned all accounts by name+city, shared email, and shared street address. Found ${activeGroups.length} group${activeGroups.length===1?'':'s'} that may be duplicates. For each: merge to combine info into one row, delete individual copies, or skip if it's not actually a duplicate.`
      : `${activeGroups.length} business${activeGroups.length===1?'':'es'} in the DB now have more than one account with the same name + city. For each: merge to combine into one, delete individual copies, or skip if not actually a duplicate.`;
    ui.modal(`
      <h3>${heading}</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">${intro} Accounts with attached orders/notes/reminders/contacts show what would be lost — deleting cascades.</p>
      ${activeGroups.map(g => `
        <div style="border:1px solid var(--line); border-radius:6px; margin:8px 0">
          <div style="padding:8px 10px; background:var(--panel-2, rgba(0,0,0,0.15)); border-bottom:1px solid var(--line); display:flex;justify-content:space-between;align-items:center;gap:8px">
            <div style="font-weight:600">${esc(g[0].business_name)} — ${esc(g[0].business_city || '(no city)')}</div>
            <button class="icon-btn ghost" style="padding:2px 8px;font-size:12px" onclick="accounts._skipDupGroup('${g[0].id}')" title="Not a real duplicate — hide this group for the session">Skip</button>
          </div>
          ${g.map(rowHtml).join('')}
        </div>
      `).join('')}
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn ghost" onclick="ui.closeModal(); accounts._importDupState=null">Close — keep all</button>
      </div>
    `);
  },

  async _importDeleteDup(accountId){
    const st = accounts._importDupState;
    if(!st) return;
    const nOrd = st.ordersByAcc[accountId] || 0;
    const nNotes = st.notesByAcc[accountId] || 0;
    const nRem = st.remindersByAcc[accountId] || 0;
    const nCont = st.contactsByAcc[accountId] || 0;
    const hasData = nOrd || nNotes || nRem || nCont;
    const warning = hasData
      ? `\n\n⚠ This account has attached data that will ALSO be deleted:\n  · ${nOrd} order(s)\n  · ${nNotes} note(s)\n  · ${nRem} reminder(s)\n  · ${nCont} contact(s)\n\nAre you sure?`
      : '\n\nNo attached data — safe to delete.';
    if(!confirm('Delete this duplicate account?' + warning)) return;
    const r = await sb.from('accounts').delete().eq('id', accountId).select();
    if(r.error){ ui.err(r.error); return; }
    ui.toast('Duplicate deleted');
    /* Prune from state and re-render */
    st.groups = st.groups.map(g => g.filter(a => a.id !== accountId));
    accounts._renderImportDupModal();
    accounts.render();
    dashboard.render();
  },

  /* Admin-facing "scan the whole DB for duplicates" trigger. Reuses the
     same review + merge modal the post-import flow uses. Matches on:
       · name + city (tightest match)
       · shared email (catches typo variations of the name)
       · street + city (catches spelling variations of both name and email)
     A group is returned when 2+ rows agree on ANY of those keys.
     Skipped rows are session-only (a "skip" button hides a group so
     admin can defer the decision). */
  _dupIgnoreIds: new Set(),
  async findDuplicates(){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    ui.busy(true);
    const r = await sb.from('accounts').select('id, account_number, business_name, business_city, business_state, business_zip, business_street, email, rep_id, created_at');
    ui.busy(false);
    if(r.error){ ui.err(r.error); return; }
    const all = r.data || [];
    const norm = s => String(s || '').trim().toLowerCase();

    /* Union-find so a chain (A~B via name, B~C via email) becomes one
       group instead of two overlapping pairs. */
    const parent = {};
    const find = x => (parent[x] === x ? x : parent[x] = find(parent[x]));
    const union = (a, b) => { const ra = find(a), rb = find(b); if(ra !== rb) parent[ra] = rb; };
    for(const a of all){ parent[a.id] = a.id; }

    const bucketsByKey = (getKey) => {
      const m = {};
      for(const a of all){
        const k = getKey(a);
        if(!k) continue;
        (m[k] = m[k] || []).push(a.id);
      }
      return m;
    };
    const link = (buckets) => {
      for(const ids of Object.values(buckets)){
        if(ids.length < 2) continue;
        for(let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
      }
    };
    link(bucketsByKey(a => norm(a.business_name) ? norm(a.business_name) + '|' + norm(a.business_city) : ''));
    link(bucketsByKey(a => norm(a.email)));
    link(bucketsByKey(a => norm(a.business_street) && norm(a.business_city) ? norm(a.business_street) + '|' + norm(a.business_city) : ''));

    /* Collect groups (size ≥ 2) that aren't already skipped this session. */
    const byRoot = {};
    for(const a of all){
      if(accounts._dupIgnoreIds.has(a.id)) continue;
      const root = find(a.id);
      (byRoot[root] = byRoot[root] || []).push(a);
    }
    const groups = Object.values(byRoot).filter(g => g.length > 1);

    if(!groups.length){
      ui.toast('No duplicates found. 🎉');
      return;
    }

    /* Sort each group by created_at ASC so the older record shows first. */
    groups.forEach(g => g.sort((a, b) => String(a.created_at||'').localeCompare(String(b.created_at||''))));

    /* Fetch attached-data counts for every candidate. */
    const ids = groups.flat().map(a => a.id);
    const [ordersR, notesR, remindersR, contactsR] = await Promise.all([
      sb.from('orders').select('id, account_id').in('account_id', ids),
      sb.from('account_notes').select('id, account_id').in('account_id', ids),
      sb.from('reminders').select('id, account_id').in('account_id', ids),
      sb.from('account_contacts').select('id, account_id').in('account_id', ids).is('deleted_at', null),
    ]);
    const countBy = arr => {
      const m = {};
      for(const x of (arr.data || [])) m[x.account_id] = (m[x.account_id] || 0) + 1;
      return m;
    };
    accounts._importDupState = {
      groups,
      newIdSet: new Set(),   /* nothing is "just imported" in this manual scan */
      ordersByAcc:   countBy(ordersR),
      notesByAcc:    countBy(notesR),
      remindersByAcc: countBy(remindersR),
      contactsByAcc: countBy(contactsR),
      mode: 'manual_scan'
    };
    accounts._renderImportDupModal();
  },

  _skipDupGroup(firstId){
    const st = accounts._importDupState;
    if(!st) return;
    const g = st.groups.find(gr => gr.some(a => a.id === firstId));
    if(!g) return;
    /* Add every id in the group to the session-ignore set so future
       findDuplicates() scans skip it too, and drop it from the modal. */
    for(const a of g) accounts._dupIgnoreIds.add(a.id);
    st.groups = st.groups.filter(gr => gr !== g);
    accounts._renderImportDupModal();
  },

  /* ---------- MERGE ACCOUNTS ---------- */
  /* Given a chosen "primary" account and its duplicate group, pick which
     row to fold into it. Opens a follow-up modal that shows the merge
     preview — every field where the primary is empty and the other has a
     value gets highlighted as a fill-in, related data (orders, notes,
     reminders, contacts, forecasts) shows the counts that will move over,
     and a single Apply Merge button commits everything as a series of
     table updates + one final delete. */
  _mergableFields: [
    'business_name','billing_name','type',
    'business_street','business_suite','business_city','business_state','business_zip',
    'billing_street','billing_suite','billing_city','billing_state','billing_zip',
    'business_address','billing_address','billing_same_as_business',
    'business_phone','cell','email','website',
    'sales_tax_license','sales_tax_state','tax_exempt','opt_in',
    'shopify_customer_id'
  ],
  _openMergePicker(keepId){
    const st = accounts._importDupState;
    if(!st) return;
    /* Find the group this account is in and get the OTHER rows in it. */
    const group = (st.groups || []).find(g => g.some(a => a.id === keepId));
    if(!group) return;
    const others = group.filter(a => a.id !== keepId);
    if(others.length === 0){ ui.toast('Nothing to merge — this is the only row left in the group.'); return; }
    /* Single-other case (the common one from a pair) skips the picker
       and goes straight to preview. */
    if(others.length === 1){
      accounts._openMergePreview(keepId, others[0].id);
      return;
    }
    /* 3+ rows in a group — let admin pick which "other" to fold in. */
    const list = others.map(a => `
      <div style="padding:6px 0;border-top:1px solid var(--line);display:flex;gap:8px;align-items:center">
        <div style="flex:1"><b>${esc(a.account_number)}</b> · rep ${esc(a.rep_id||'—')} · ${esc(a.email||'no email')}</div>
        <button class="icon-btn primary" onclick="accounts._openMergePreview('${keepId}','${a.id}')">Fold this in →</button>
      </div>`).join('');
    ui.modal(`
      <h3>Which one do you want to fold in?</h3>
      <p class="muted" style="font-size:13px">Its info will fill in any empty fields on the primary, and its orders/notes/reminders/contacts/forecasts will move over. Then it'll be deleted.</p>
      ${list}
      <div class="row" style="gap:8px;margin-top:10px"><button class="icon-btn ghost" onclick="accounts._renderImportDupModal()">Back to duplicates</button></div>
    `);
  },

  async _openMergePreview(keepId, otherId){
    ui.busy(true);
    const [keepR, otherR] = await Promise.all([
      sb.from('accounts').select('*').eq('id', keepId).single(),
      sb.from('accounts').select('*').eq('id', otherId).single(),
    ]);
    ui.busy(false);
    if(keepR.error || otherR.error){ ui.err(keepR.error || otherR.error); return; }
    const keep = keepR.data, other = otherR.data;

    /* Field-level analysis: which fields will fill in, which will stay,
       which are the same on both. Only mergableFields are considered so
       we never touch id/account_number/created_at/rep_id etc. */
    const isEmpty = v => v === null || v === undefined || v === '' || v === false;
    /* Yes/no settings: an explicit "no" on the kept account is a real
       answer (opted OUT, taxable) — not a blank to be filled from the
       duplicate. Only a missing value counts as empty for these. */
    const boolFields = new Set(['opt_in', 'tax_exempt', 'billing_same_as_business']);
    const emptyFor = (f, v) => boolFields.has(f) ? (v === null || v === undefined) : isEmpty(v);
    const fills = []; /* filled from other */
    const conflicts = []; /* both non-empty, differ */
    const same = []; /* both same value */
    for(const f of accounts._mergableFields){
      const kv = keep[f], ov = other[f];
      if(emptyFor(f, kv) && !emptyFor(f, ov)) fills.push({field: f, value: ov});
      else if(!emptyFor(f, kv) && !emptyFor(f, ov) && String(kv) !== String(ov)) conflicts.push({field: f, keep: kv, other: ov});
      else if(!emptyFor(f, kv) && !emptyFor(f, ov)) same.push({field: f, value: kv});
    }

    /* Related-data counts to move over (all get their account_id set to keepId). */
    const [ords, notes, rems, conts, fcsts] = await Promise.all([
      sb.from('orders').select('id', {count:'exact', head:true}).eq('account_id', otherId),
      sb.from('account_notes').select('id', {count:'exact', head:true}).eq('account_id', otherId),
      sb.from('reminders').select('id', {count:'exact', head:true}).eq('account_id', otherId),
      sb.from('account_contacts').select('id', {count:'exact', head:true}).eq('account_id', otherId).is('deleted_at', null),
      sb.from('forecasts').select('id', {count:'exact', head:true}).eq('account_id', otherId),
    ]);
    const move = {
      orders:    ords.count || 0,
      notes:     notes.count || 0,
      reminders: rems.count || 0,
      contacts:  conts.count || 0,
      forecasts: fcsts.count || 0,
    };

    /* Stash the plan so Apply Merge can execute without re-fetching. */
    accounts._mergePlan = { keepId, otherId, fills, conflicts, move };

    const fmtVal = v => v === null || v === undefined ? '(null)' : String(v);
    const fillList = fills.length
      ? `<div style="margin-top:12px"><b>${fills.length} field${fills.length===1?'':'s'} will fill in from ${esc(other.account_number)}:</b><ul style="margin:4px 0 0 20px;padding:0">${
          fills.map(f => `<li style="font-size:13px"><b>${esc(f.field)}</b>: ${esc(fmtVal(f.value))}</li>`).join('')
        }</ul></div>`
      : '';
    const conflictList = conflicts.length
      ? `<div style="margin-top:12px"><b>${conflicts.length} conflict${conflicts.length===1?'':'s'} — primary wins (nothing overwritten):</b><ul style="margin:4px 0 0 20px;padding:0">${
          conflicts.map(c => `<li style="font-size:13px"><b>${esc(c.field)}</b>: keep <span class="badge ok">${esc(fmtVal(c.keep))}</span>, drop <span class="badge">${esc(fmtVal(c.other))}</span></li>`).join('')
        }</ul></div>`
      : '';
    const moveList = (move.orders || move.notes || move.reminders || move.contacts || move.forecasts)
      ? `<div style="margin-top:12px"><b>Related data moving to ${esc(keep.account_number)}:</b><ul style="margin:4px 0 0 20px;padding:0">${
          [
            move.orders    ? `<li>${move.orders} order${move.orders===1?'':'s'}</li>` : '',
            move.notes     ? `<li>${move.notes} note${move.notes===1?'':'s'}</li>` : '',
            move.reminders ? `<li>${move.reminders} reminder${move.reminders===1?'':'s'}</li>` : '',
            move.contacts  ? `<li>${move.contacts} contact${move.contacts===1?'':'s'}</li>` : '',
            move.forecasts ? `<li>${move.forecasts} forecast${move.forecasts===1?'':'s'}</li>` : '',
          ].filter(Boolean).join('')
        }</ul></div>`
      : '<div style="margin-top:12px" class="muted" style="font-size:13px">No orders/notes/reminders/contacts/forecasts on the record being folded in.</div>';

    ui.modal(`
      <h3>Preview merge</h3>
      <div style="padding:8px;background:var(--panel-2, rgba(0,0,0,0.08));border-radius:6px">
        <b>Keeping:</b> ${esc(keep.account_number)} · ${esc(keep.business_name||'(unnamed)')}<br>
        <b>Folding in & deleting:</b> ${esc(other.account_number)} · ${esc(other.business_name||'(unnamed)')}
      </div>
      ${fillList || '<div style="margin-top:12px" class="muted" style="font-size:13px">No empty fields on the primary to fill in.</div>'}
      ${conflictList}
      ${moveList}
      ${same.length ? `<div class="muted" style="font-size:11px;margin-top:12px">${same.length} field${same.length===1?'':'s'} already match on both records — no change needed.</div>` : ''}
      <div class="row" style="gap:8px;margin-top:14px">
        <button class="icon-btn primary" onclick="accounts._applyMerge()">Apply merge</button>
        <button class="icon-btn ghost" onclick="accounts._renderImportDupModal()">Back to duplicates</button>
      </div>
    `);
  },

  async _applyMerge(){
    const plan = accounts._mergePlan;
    if(!plan){ ui.toast('No merge plan loaded.'); return; }
    const { keepId, otherId, fills, move } = plan;
    ui.busy(true);
    try {
      /* Single transactional RPC call. Previously this was 5+ separate
         writes that could fail midway, leaving a half-merged state
         (orders on the keeper, notes still on the fold-in, both
         accounts alive). The merge_accounts Postgres function wraps the
         whole sequence in one transaction — any step failure rolls
         back automatically. */
      const fillsObj = {};
      for(const f of (fills || [])){ fillsObj[f.field] = f.value; }
      const r = await sb.rpc('merge_accounts', { keep_id: keepId, other_id: otherId, fills: fillsObj });
      if(r.error) throw r.error;

      /* 4. Push the surviving account to Shopify so the linked Shopify
         customer picks up any field that was filled from the fold-in
         (crucially the email — this was the ORD-1037 gap: merge
         consolidated CRM data but left Shopify customer A emailless). */
      const inTestMode = !!(cache.me && cache.me.test_mode && cache.me.role !== 'admin');
      if(shopify.mode() === 'live' && !inTestMode){
        try {
          await shopify.call('update_account', { account_id: keepId });
        } catch(e){
          console.warn('[merge] post-merge Shopify sync failed:', e?.message || e);
          /* Non-fatal — the CRM-side merge is already done. Dan can
             re-sync later via the account's save button. */
        }
      }

      accounts._mergePlan = null;
      /* Prune from the dupe review state and re-render. */
      const st = accounts._importDupState;
      if(st){
        st.groups = st.groups.map(g => g.filter(a => a.id !== otherId));
      }
      ui.busy(false);
      ui.toast(`Merged ${fills.length} field${fills.length===1?'':'s'} and ${move.orders+move.notes+move.reminders+move.contacts+move.forecasts} related record${(move.orders+move.notes+move.reminders+move.contacts+move.forecasts)===1?'':'s'}.`);
      accounts._renderImportDupModal();
      accounts.render();
      dashboard.render();
    } catch(e){
      ui.busy(false);
      ui.err(e);
    }
  }
};

/* ---------- ORDERS ---------- */
/* Test-mode orders (is_test = true) are excluded from every list here so
   they never inflate KPIs, dashboards, commissions, or the Orders list.
   `is_test IS NOT true` catches both false and null (older orders that
   pre-date the column). */
const orders = {
  async listMTD(){
    const from = tz.startOfDayUTC(startOfMonth()); /* month start in Denver time, same as Reports */
    const { data, error } = await sb.from('orders').select('*').eq('status','finalized').gte('placed_at', from).not('is_test','is',true);
    if(error){ ui.err(error); return []; }
    return data || [];
  },
  async lastForAccount(accountId){
    const { data, error } = await sb.from('orders').select('*').eq('account_id', accountId).not('is_test','is',true).order('placed_at',{ascending:false}).limit(1);
    if(error){ return null; }
    return (data && data[0]) || null;
  },
  async listAll(){
    const { data, error } = await sb.from('orders').select('*').not('is_test','is',true).order('placed_at',{ascending:false});
    if(error){ ui.err(error); return []; }
    return data || [];
  },
  async render(){
    /* rep filter (admin only). First render in this session defaults to
       admin's own rep_id so admin lands on their own orders. Once admin
       changes it, their choice is preserved. */
    const rf = document.getElementById('ord-rep-filter');
    if(rf){
      const wantDefault = auth.isAdmin() && !orders._repFilterDefaulted;
      const curR = wantDefault ? (auth.repId() || '') : rf.value;
      const reps = (cache.reps || []).filter(r => r.rep_id);
      rf.innerHTML = '<option value="">All reps</option>' + reps.map(r =>
        `<option value="${esc(r.rep_id)}" ${curR===r.rep_id?'selected':''}>${esc(r.name||r.email)} (${esc(r.rep_id)})</option>`
      ).join('');
      if(wantDefault){ orders._repFilterDefaulted = true; }
    }
    const repFilter = (rf && auth.isAdmin()) ? rf.value : '';

    const q = normSearch(document.getElementById('ord-search').value || '');
    const words = q ? q.split(/\s+/).filter(Boolean) : [];
    const accts = await accounts.list();
    const acctMap = {}; accts.forEach(a=>acctMap[a.id]=a);
    const list = (await orders.listAll()).filter(o=>{
      const a = acctMap[o.account_id];
      /* Rep name lookup — admin sees all reps in cache.reps, so typing
         "Dan" or "Dan Johnson" matches every order for R-001 without
         admin needing to remember the ID. Rep users have self-only
         cache.reps, which is fine since they only see their own orders. */
      const rep = (cache.reps || []).find(r => r.rep_id === o.rep_id) ||
                  (cache.repsFull || []).find(r => r.rep_id === o.rep_id);
      const repName = rep ? (rep.name || rep.email || '') : '';
      const hay = normSearch([o.order_number||'', a?.business_name, a?.billing_name, a?.account_number, a?.business_city, o.rep_id, repName].filter(Boolean).join(' '));
      const matchesQ = !words.length || words.every(w => hay.includes(w));
      const matchesRep = !repFilter || o.rep_id === repFilter;
      return matchesQ && matchesRep;
    });
    const wrap = document.getElementById('ord-list');
    if(!list.length){ wrap.innerHTML='<div class="muted">No orders yet.</div>'; return; }
    wrap.innerHTML = list.map(o=>{
      const a = acctMap[o.account_id];
      const status = o.status==='finalized' ? 'ok' : (o.status==='draft' ? 'warn':'info');
      let shopBadge = '';
      if(o.shopify_status==='paid'){ shopBadge = ' <span class="badge ok">Shopify: paid</span>'; }
      else if(o.shopify_status==='fulfilled'){ shopBadge = ' <span class="badge ok">Shopify: fulfilled</span>'; }
      else if(o.shopify_draft_order_id){ shopBadge = ' <span class="badge info">Shopify: draft sent</span>'; }
      /* Retry-queue badges — surface the ORD-1024-class silent failure so
         admin sees at a glance which finalized orders haven't actually
         reached Shopify. */
      if(o.shopify_push_state === 'pending_retry')    shopBadge += ' <span class="badge warn">⏳ push pending</span>';
      else if(o.shopify_push_state === 'in_progress') shopBadge += ' <span class="badge warn">⏳ pushing…</span>';
      else if(o.shopify_push_state === 'failed_permanent') shopBadge += ' <span class="badge err">⚠ push failed (max retries)</span>';
      const invUrl = safeShopifyUrl(o.shopify_invoice_url);
      return `<div class="list-item">
        <div class="grow">
          <div class="title">${esc(o.order_number||'(draft)')} <span class="badge ${status}">${esc(o.status)}</span>${shopBadge}</div>
          <div class="meta">${esc(a?.business_name||'—')} · ${new Date(o.placed_at).toLocaleDateString()} · ${fmt$(o.total)}${invUrl?` · <a href="${esc(invUrl)}" target="_blank" rel="noopener">Invoice link</a>`:''}</div>
        </div>
        <button class="icon-btn" onclick="orders.open('${o.id}')">Open</button>
      </div>`;
    }).join('');
  },
  _draft:null,
  _taxRate:0, _taxLabel:'',
  async openNew(){ orders.open(null) },
  async open(id){
    let o = null;
    if(id){
      const r = await sb.from('orders').select('*').eq('id', id).single();
      if(r.error){ ui.err(r.error); return; }
      o = r.data;
      /* Drafts: hide the auto-added free promo lines while editing;
         buildPayload re-adds them from the paid lines on save. */
      if(o.status === 'draft' && Array.isArray(o.items)) o.items = o.items.filter(i => !orders._isBonusLine(i));
      if(o.account_id){
        const ar = await sb.from('accounts').select('sales_tax_license, sales_tax_state').eq('id', o.account_id).single();
        if(!ar.error){
          o._stl = ar.data?.sales_tax_license || '';
          o._sts = ar.data?.sales_tax_state || '';
        }
      }
    }
    const isNew = !o;
    orders._draft = o || {
      account_id:'', rep_id:auth.repId(),
      items:[], shipping:ref.shipDefault(), tax:0, tax_label:ref.taxLabelDefault(),
      promo_code:'', promo_effect:'', discount:0,
      payment:{method:'Visa', last4:'', esign:false},
      status:'draft', total:0, tax_exempt:false,
      _stl:'', _sts:''
    };
    orders._lastAccountId = null;
    const accs = await accounts.list();
    /* Stash the account list so the live filter can search it without
       another DB round-trip on every keystroke. */
    orders._accountList = accs;
    const accOpts = accs.map(a=>`<option value="${a.id}" data-search="${esc(((a.business_name||'')+' '+(a.account_number||'')+' '+(a.business_city||'')+' '+(a.email||'')).toLowerCase())}" ${orders._draft.account_id===a.id?'selected':''}>${esc(a.account_number)} — ${esc(a.business_name||'(unnamed)')}${a.business_city?' · '+esc(a.business_city):''}</option>`).join('');
    const repOpts = cache.reps.length
      ? cache.reps.map(r=>`<option value="${esc(r.rep_id||'')}" ${orders._draft.rep_id===r.rep_id?'selected':''}>${esc(r.name||r.email)} (${esc(r.rep_id||'no id')})</option>`).join('')
      : `<option>${esc(auth.repId()||'')}</option>`;
    /* Reps must NOT see stock counts (admin only). We still emit data-stock
       for the admin path so their stock warnings continue to work; for reps
       we omit data-stock entirely so the guard in addItem/setQty is skipped. */
    const showStock = auth.isAdmin();
    const prodOpts = cache.products.map(p => {
      const stockAttr = showStock ? ` data-stock="${p.stock}"` : '';
      const stockLabel = showStock ? ` (stock ${p.stock})` : '';
      return `<option value="${p.sku}" data-price="${p.price}" data-name="${esc(p.name)}"${stockAttr}>${p.sku} · ${esc(p.name)} · ${fmt$(p.price)}${stockLabel}</option>`;
    }).join('');

    /* If we just came back from a re-send action, show a persistent banner
       at the top of the modal with the result. Consume the notice so it
       doesn't reappear on the next open. */
    const noticeBanner = (() => {
      const n = orders._pendingResendNotice;
      orders._pendingResendNotice = null;
      if(!n) return '';
      const bg = n.ok ? 'rgba(80,200,120,0.15)' : 'rgba(220,80,80,0.18)';
      const border = n.ok ? '#5ac879' : '#e05555';
      const icon = n.ok ? '✅' : '⚠️';
      return `<div style="background:${bg};border:1px solid ${border};border-radius:6px;padding:10px 12px;margin:0 0 10px;font-size:13px">
        ${icon} ${esc(n.msg)}
      </div>`;
    })();

    ui.modal(`
      <h3>${isNew?'New order':'Order · '+esc(orders._draft.order_number||'(draft)')}</h3>
      ${noticeBanner}
      <div class="grid-2">
        <div>
          <label>Account</label>
          <input id="o-acc-search" placeholder="Search by name, contact, account #, city, email…" oninput="orders._filterAccounts()" style="margin-bottom:6px" autocomplete="off"/>
          <select id="o-acc" onchange="orders.refresh()" size="1">${accOpts || '<option value="">— no accounts —</option>'}</select>
          <div id="o-acc-count" class="muted" style="font-size:11px;margin-top:4px">${accs.length} account${accs.length===1?'':'s'}</div>
        </div>
        <div><label>Rep</label><select id="o-rep" ${auth.isAdmin()?'':'disabled'}>${repOpts}</select></div>
      </div>

      <div class="card" style="margin-top:10px">
        <h2>Items</h2>
        <div class="row" style="gap:8px;margin-bottom:8px">
          <select id="o-sku" style="flex:2">${prodOpts}</select>
          <input id="o-qty" type="number" min="1" value="1" style="max-width:90px"/>
          <button class="icon-btn" onclick="orders.addItem()">Add</button>
        </div>
        <div id="o-items"></div>
      </div>

      <div class="card">
        <h2>Promotion / shipping / tax</h2>
        <div class="grid-3">
          <div><label>Promo code</label>
            <div class="row" style="gap:6px">
              <input id="o-promo" value="${esc(orders._draft.promo_code||'')}" placeholder="e.g. WELCOME10"/>
              <button class="icon-btn" onclick="orders.applyPromo()">Apply</button>
            </div>
            <div class="muted" id="o-promo-msg" style="font-size:12px;margin-top:4px">${esc(orders._draft.promo_effect||'No code applied')}</div>
          </div>
          <div><label>Shipping <span class="muted" style="font-size:11px">(pick a preset or type custom on the right)</span></label>
            <div class="row" style="gap:6px;align-items:stretch">
              <select id="o-ship-preset" style="flex:1" onchange="orders._shipPresetChanged()">
                ${orders._shipOptions(orders._draft.shipping)}
              </select>
              <input id="o-ship" type="number" step="0.01" min="0" placeholder="Or $"
                     style="width:100px"
                     value="${(orders._draft.shipping!=null && !orders._isShipPreset(orders._draft.shipping)) ? Number(orders._draft.shipping) : ''}"
                     onchange="orders.recompute()"
                     oninput="orders.recompute()"/>
            </div>
          </div>
          <div><label>Tax (auto)</label><input id="o-tax" readonly value="${Number(orders._draft.tax||0).toFixed(2)}"/></div>
        </div>
        <div class="muted" id="o-tax-note" style="font-size:12px;margin-top:6px"></div>
      </div>

      <div class="card">
        <h2>Tax exempt status</h2>
        <div class="grid-3">
          <div>
            <label>Tax exempt</label>
            <label class="toggle"><input type="checkbox" id="o-exempt" ${orders._draft.tax_exempt?'checked':''} onchange="orders.refresh()"/> <span>Do not charge sales tax</span></label>
          </div>
          <div><label>Sales tax license #</label><input id="o-stl" value="${esc(orders._draft._stl||'')}" placeholder="Optional documentation"/></div>
          <div><label>License state</label><input id="o-sts" value="${esc(orders._draft._sts||'')}" placeholder="CO"/></div>
        </div>
        <div class="muted" style="font-size:12px;margin-top:6px">Saving the order updates the account so future orders for the same account inherit these settings.</div>
      </div>

      <div class="card">
        <h2>Payment</h2>
        <div class="grid-3">
          <div><label>Method</label>
            <select id="o-pay-method">
              ${['Visa','Mastercard','Amex','Apple Pay','Venmo','PayPal','ACH'].map(m=>`<option ${orders._draft.payment?.method===m?'selected':''}>${m}</option>`).join('')}
            </select>
          </div>
          <div><label>Card last 4 (if card)</label><input id="o-pay-l4" value="${esc(orders._draft.payment?.last4||'')}" maxlength="4"/></div>
          <div><label>Authorization signature <span class="muted" style="font-size:11px;font-weight:400">(optional)</span></label>
            <div id="o-sig-wrap"></div>
          </div>
        </div>
        <p class="muted" style="font-size:12px;margin:8px 0 0">All sales final. No payment terms. Returns only for shipping damage (case-by-case). Card data is never stored in the CRM — production uses Shopify Payments / tokenized vault.</p>
      </div>

      <div class="card">
        <div class="grow">
          <div><b>Subtotal</b> <span id="o-sub">$0.00</span></div>
          <div><b>Discount</b> <span id="o-disc">$0.00</span></div>
          <div><b>Shipping</b> <span id="o-shipv">$0.00</span></div>
          <div><b>Tax</b> <span id="o-taxv">$0.00</span> <span class="muted" id="o-taxlbl"></span></div>
          <div style="font-size:18px;margin-top:6px"><b>Total</b> <span id="o-total">$0.00</span></div>
        </div>
      </div>

      <div class="row" style="gap:8px;margin-top:6px">
        ${orders._draft.status !== 'finalized' ? `<button class="icon-btn" onclick="orders.saveDraft('${orders._draft.id||''}', ${isNew})">Save draft</button>` : ''}
        ${orders._draft.status !== 'finalized' ? `<button class="icon-btn primary" onclick="orders.finalize('${orders._draft.id||''}', ${isNew})">${(cache.me && cache.me.test_mode && cache.me.role !== 'admin') ? '🧪 Complete (test only)' : 'Finalize & invoice'}</button>` : ''}
        ${(() => {
          /* State-aware Shopify action button on FINALIZED orders. Three cases:
             (a) Not linked to a Shopify draft yet — auto-push must have failed
                 or predated integration. Show 'Push to Shopify' (original manual
                 push flow — creates the draft + sends the invoice).
             (b) Linked to a Shopify draft — invoice was already sent when the
                 order was finalized. Show 'Re-send invoice' with an in-CRM
                 confirmation modal so the rep can't accidentally spam the
                 customer with duplicates.
             (c) Draft (not yet finalized) — no button here; Save/Finalize handle it. */
          if(isNew) return '';
          if(shopify.mode() !== 'live') return '';
          if(cache.me && cache.me.test_mode && cache.me.role !== 'admin') return '';
          if(orders._draft.status !== 'finalized') return '';
          const hasShopifyDraft = !!orders._draft.shopify_draft_order_id;
          if(hasShopifyDraft){
            return `<button class="icon-btn" onclick="orders.resendInvoice('${orders._draft.id}')">📧 Re-send invoice</button>`;
          } else {
            return `<button class="icon-btn" onclick="orders.pushToShopify('${orders._draft.id}')">Push to Shopify</button>`;
          }
        })()}
        ${!isNew && orders._draft.status === 'draft' ? `<button class="icon-btn danger" onclick="orders.remove('${orders._draft.id}')">Delete</button>`:''}
        <button class="icon-btn ghost" onclick="ui.closeModal()">Close</button>
      </div>
      ${!isNew && orders._draft.status === 'finalized' ? '<p class="muted" style="font-size:12px;margin-top:8px">📋 This order is finalized — read-only. To void or refund, do it in Shopify. To create a similar new order, use "+ New Order".</p>' : ''}
    `);
    /* For existing orders, mark account as already-loaded so refresh() doesn't overwrite the order's saved tax_exempt */
    if(!isNew && orders._draft.account_id){
      orders._lastAccountId = orders._draft.account_id;
    }
    orders.renderItems();
    orders.renderSig();
    orders.refresh();
  },
  renderSig(){
    const wrap = document.getElementById('o-sig-wrap'); if(!wrap) return;
    const sig = safeSignature(orders._draft.payment?.signature);
    if(sig){
      const when = orders._draft.payment.signed_at ? new Date(orders._draft.payment.signed_at).toLocaleString() : '';
      wrap.innerHTML = `
        <div style="background:white;border:1px solid var(--line);border-radius:6px;padding:4px;margin-bottom:4px">
          <img src="${sig}" style="display:block;width:100%;max-height:50px;object-fit:contain"/>
        </div>
        <div class="muted" style="font-size:11px;margin-bottom:4px">Signed ${esc(when)}</div>
        <button class="icon-btn" onclick="orders.getSignature()" style="width:100%">Re-sign</button>`;
    } else {
      wrap.innerHTML = `<button class="icon-btn" onclick="orders.getSignature()" style="width:100%">Get signature</button>`;
    }
  },
  async getSignature(){
    const accId = document.getElementById('o-acc').value;
    const accList = await accounts.list();
    const acc = accList.find(a=>a.id===accId);
    const method = document.getElementById('o-pay-method').value;
    const last4 = document.getElementById('o-pay-l4').value;
    /* Make sure total is current */
    orders.recompute();
    const total = orders._draft.total || 0;
    const r = await sigpad.open({
      customer: acc?.billing_name || acc?.business_name || '',
      method, last4,
      amount: fmt$(total)
    });
    if(r.signed){
      orders._draft.payment = orders._draft.payment || {};
      orders._draft.payment.signature = r.dataUrl;
      orders._draft.payment.signed_at = r.signedAt;
      orders.renderSig();
      ui.toast('Signature captured');
    }
  },
  async refresh(){
    const accId = document.getElementById('o-acc').value;
    const acc = (await accounts.list()).find(a=>a.id===accId);
    /* When the account picker changes, repopulate the form's tax-exempt/license/state from the account */
    if(acc && orders._lastAccountId !== acc.id){
      orders._lastAccountId = acc.id;
      const ex = document.getElementById('o-exempt');
      const stl = document.getElementById('o-stl');
      const sts = document.getElementById('o-sts');
      if(ex)  ex.checked = !!acc.tax_exempt;
      if(stl) stl.value  = acc.sales_tax_license || '';
      if(sts) sts.value  = acc.sales_tax_state || '';
    }
    const exempt = document.getElementById('o-exempt')?.checked;
    const stl = (document.getElementById('o-stl')?.value || '').trim();
    const sts = (document.getElementById('o-sts')?.value || '').trim();
    let rate = ref.taxRateDefault(), label = ref.taxLabelDefault();
    let note = `Default: ${label} (${(rate*100).toFixed(2)}%).`;
    if(exempt){
      rate = 0;
      label = stl ? `Tax-exempt (license ${stl}${sts?', '+sts:''})` : 'Tax-exempt';
      note = `Tax exempt — no sales tax collected.`;
    }
    orders._taxRate = rate; orders._taxLabel = label;
    document.getElementById('o-tax-note').textContent = note;
    orders.recompute();
  },
  renderItems(){
    const wrap = document.getElementById('o-items');
    const items = orders._draft.items || [];
    if(!items.length){ wrap.innerHTML='<div class="muted">No items yet.</div>'; return; }
    wrap.innerHTML = `<div class="table-wrap"><table>
      <tr><th>SKU</th><th>Item</th><th>Qty</th><th>Price</th><th>Line</th><th></th></tr>
      ${items.map((it,i)=>`
        <tr>
          <td class="nowrap">${esc(it.sku)}</td>
          <td>${esc(it.name)}</td>
          <td><input type="number" min="1" value="${it.qty}" style="width:80px" onchange="orders.setQty(${i}, this.value)"/></td>
          <td>${fmt$(it.price)}</td>
          <td>${fmt$(it.qty*it.price)}</td>
          <td><button class="icon-btn ghost" onclick="orders.removeItem(${i})">✕</button></td>
        </tr>`).join('')}
    </table></div>`;
  },
  addItem(){
    const sel = document.getElementById('o-sku');
    const opt = sel.selectedOptions[0]; if(!opt) return;
    const qty = Math.max(1, parseInt(document.getElementById('o-qty').value||'1',10));
    const stock = parseInt(opt.dataset.stock || '0', 10);
    /* Stock warning — reps see a caution when ordering more than what's in
       stock so they don't accidentally oversell. Admin sees the same warning
       but can proceed. Non-admin gets a hard block. */
    /* Only warn when stock is a POSITIVE number being exceeded. stock=0 is
       ambiguous — could mean "actually out" or "inventory tracking disabled in
       Shopify" or "sync ran before stock was entered." Blocking on 0 caused
       reps to be locked out of ordering perfectly-available items. Merchant
       controls oversell prevention in Shopify itself. */
    /* Only trigger the stock guard for admins — reps don't see stock at all,
       so they must not see stock-related warnings either. stock === null (data
       attribute omitted for reps) also short-circuits this. */
    if(auth.isAdmin() && stock > 0 && qty > stock){
      const msg = `Only ${stock} units of ${opt.dataset.name} in stock. Ordering ${qty} exceeds available inventory.`;
      if(!auth.isAdmin()){ ui.toast(msg); return; }
      if(!confirm(msg + '\n\nProceed anyway?')) return;
    }
    (orders._draft.items ||= []).push({sku:opt.value, name:opt.dataset.name, price:parseFloat(opt.dataset.price), qty});
    orders.renderItems(); orders.recompute();
  },
  setQty(i,v){
    const newQty = Math.max(1, parseInt(v||'1',10));
    const item = orders._draft.items[i];
    /* Same stock guard applies when the qty is edited later. */
    const prod = cache.products?.find(p => p.sku === item?.sku);
    const stock = prod ? Number(prod.stock || 0) : -1;
    /* Same rule as addItem: stock=0 is ambiguous, only warn on positive stock. */
    if(auth.isAdmin() && stock > 0 && newQty > stock){
      const msg = `Only ${stock} units of ${item.name} in stock. ${newQty} exceeds available inventory.`;
      if(!auth.isAdmin()){ ui.toast(msg); orders.renderItems(); return; }
      if(!confirm(msg + '\n\nProceed anyway?')) { orders.renderItems(); return; }
    }
    item.qty = newQty;
    orders.renderItems(); orders.recompute();
  },
  removeItem(i){ orders._draft.items.splice(i,1); orders.renderItems(); orders.recompute(); },
  applyPromo(){
    const code = (document.getElementById('o-promo').value||'').trim().toUpperCase();
    document.getElementById('o-promo').value = code;
    const p = cache.promotions.find(x=>x.code===code && x.active);
    const items = orders._draft.items || [];
    /* Promo min_qty is in UNITS (BOGO48 means 48 units, FREESHIP24 means
       24 units). The cart's qty field is in whatever the SKU represents
       (cases, singles, etc.) — "APP-LIP-TX-24" is 1 case = 24 units.
       Pack size is parsed off the trailing "-NN" on the SKU; a SKU
       without that suffix is treated as 1 unit per entry.  */
    const unitsPerPack = (sku) => {
      const m = String(sku || '').match(/-(\d+)$/);
      return m ? parseInt(m[1], 10) || 1 : 1;
    };
    const units = items.reduce((s, i) => s + (Number(i.qty) || 0) * unitsPerPack(i.sku), 0);
    if(!p){
      orders._draft.promo_code=''; orders._draft.promo_effect=''; orders._draft.discount=0;
      document.getElementById('o-promo-msg').textContent = code ? 'Code not found / inactive' : 'No code applied';
      orders.recompute(); return;
    }
    if(p.min_qty && units < p.min_qty){
      orders._draft.promo_code=''; orders._draft.promo_effect=''; orders._draft.discount=0;
      document.getElementById('o-promo-msg').textContent = `Requires ${p.min_qty}+ units (current ${units}).`;
      orders.recompute(); return;
    }
    orders._draft.promo_code = p.code;
    if(p.kind==='percent') orders._draft.promo_effect = `${p.value}% off subtotal`;
    else if(p.kind==='shipping') orders._draft.promo_effect = 'Free shipping';
    else if(p.kind==='bonus') orders._draft.promo_effect = `Buy ${p.min_qty}, get ${p.min_qty} free — doubles the shipment at save`;
    else if(p.kind==='access') orders._draft.promo_effect = p.perks || 'Access perk';
    document.getElementById('o-promo-msg').textContent = orders._draft.promo_effect;
    orders.recompute();
  },
  /* --- Shipping presets --- $0, $30 (minimum), $50 (expedited), and Other
     for anything else. "Other" reveals focus on the small text input next
     to the dropdown so the rep can type any amount. */
  _SHIP_PRESETS: [
    { value: 0,  label: 'Free ($0.00)' },
    { value: 30, label: 'Minimum ($30.00)' },
    { value: 50, label: 'Expedited ($50.00)' },
  ],
  _isShipPreset(v){
    const n = Number(v || 0);
    return orders._SHIP_PRESETS.some(p => Math.abs(p.value - n) < 0.005);
  },
  _shipOptions(currentVal){
    const cur = Number(currentVal || 0);
    const isCustom = currentVal != null && currentVal !== '' && !orders._isShipPreset(currentVal);
    const opts = orders._SHIP_PRESETS.map(p => {
      const sel = (!isCustom && Math.abs(cur - p.value) < 0.005) ? 'selected' : '';
      return `<option value="${p.value}" ${sel}>${p.label}</option>`;
    }).join('');
    return opts + `<option value="__custom" ${isCustom?'selected':''}>Other (type on the right →)</option>`;
  },
  _shipPresetChanged(){
    const sel = document.getElementById('o-ship-preset');
    if(!sel) return;
    if(sel.value === '__custom'){
      const custom = document.getElementById('o-ship');
      if(custom){ custom.focus(); }
    } else {
      /* Preset picked — clear the custom input so it defers to the preset. */
      const custom = document.getElementById('o-ship');
      if(custom) custom.value = '';
    }
    orders.recompute();
  },
  recompute(){
    const d = orders._draft; if(!d) return;
    const items = d.items || [];
    const sub = round2(items.reduce((s,i)=>s+i.qty*i.price,0));
    /* Re-validate the applied promo (not on finalized orders, which are
       read-only history). */
    if(d.promo_code && d.status !== 'finalized'){
      const why = orders._promoInvalidReason(d.promo_code, items);
      if(why){
        d.promo_code = ''; d.promo_effect = ''; d.discount = 0;
        const msgEl = document.getElementById('o-promo-msg');
        if(msgEl) msgEl.textContent = why;
      }
    }
    const p = cache.promotions.find(x=>x.code===d.promo_code);
    /* Shipping resolution: custom input wins if filled; otherwise use the
       dropdown preset. Blank/0 = no charge. Never falls back to shipDefault. */
    const customRaw = document.getElementById('o-ship')?.value ?? '';
    const presetRaw = document.getElementById('o-ship-preset')?.value ?? '';
    let ship;
    if(customRaw !== ''){
      ship = parseFloat(customRaw) || 0;
    } else if(presetRaw && presetRaw !== '__custom'){
      ship = parseFloat(presetRaw) || 0;
    } else {
      ship = 0;
    }
    let disc = 0;
    if(p?.kind==='percent') disc = round2(sub * (Number(p.value)/100));
    if(p?.kind==='shipping') ship = 0;
    ship = round2(ship);
    const taxable = round2(Math.max(0, sub - disc));
    const tax = round2(taxable * (orders._taxRate||0));
    const total = round2(taxable + ship + tax);
    d.discount = disc; d.shipping = ship; d.tax = tax;
    d.tax_label = orders._taxLabel; d.total = total;
    document.getElementById('o-sub').textContent = fmt$(sub);
    document.getElementById('o-disc').textContent = fmt$(disc);
    document.getElementById('o-shipv').textContent = fmt$(ship);
    document.getElementById('o-taxv').textContent = fmt$(tax);
    document.getElementById('o-taxlbl').textContent = orders._taxLabel ? `(${orders._taxLabel})` : '';
    document.getElementById('o-total').textContent = fmt$(total);
    document.getElementById('o-tax').value = tax.toFixed(2);
  },
  collect(){
    orders.recompute(); /* totals + promo validity must be current before saving */
    const d = orders._draft;
    d.account_id = document.getElementById('o-acc').value || null;
    d.rep_id = document.getElementById('o-rep').value || auth.repId();
    /* Same resolution rule as recompute: custom input wins if filled;
       else preset dropdown; else 0. */
    const cShipCustom = document.getElementById('o-ship')?.value ?? '';
    const cShipPreset = document.getElementById('o-ship-preset')?.value ?? '';
    if(cShipCustom !== '') d.shipping = parseFloat(cShipCustom) || 0;
    else if(cShipPreset && cShipPreset !== '__custom') d.shipping = parseFloat(cShipPreset) || 0;
    else d.shipping = 0;
    const pm = orders._draft.payment || {};
    pm.method = document.getElementById('o-pay-method').value;
    pm.last4 = document.getElementById('o-pay-l4').value;
    pm.authorized = false;
    d.payment = pm;
    d.tax_exempt = document.getElementById('o-exempt').checked;
    d._stl = (document.getElementById('o-stl').value||'').trim();
    d._sts = (document.getElementById('o-sts').value||'').trim();
    return d;
  },
  /* A free line generated by a bonus promo (see buildPayload): priced $0
     and named "… (FREE — CODE)". */
  _isBonusLine(i){
    return !!i && Number(i.price) === 0 && /\(FREE — [^)]*\)\s*$/.test(String(i.name || ''));
  },
  /* Why the applied promo no longer qualifies ('' when it still does).
     Checked on every recompute so a code can't outlive its minimum after
     items are removed, or be used after it is deactivated or deleted. */
  _promoInvalidReason(code, items){
    const p = (cache.promotions || []).find(x => x.code === code);
    if(!p) return `Code ${code} removed — it no longer exists.`;
    if(!p.active) return `Code ${code} removed — it is no longer active.`;
    const unitsPerPack = sku => { const m = String(sku || '').match(/-(\d+)$/); return m ? parseInt(m[1], 10) || 1 : 1; };
    const units = (items || []).filter(i => !orders._isBonusLine(i))
      .reduce((s, i) => s + (Number(i.qty) || 0) * unitsPerPack(i.sku), 0);
    if(p.min_qty && units < p.min_qty) return `Code ${code} removed — requires ${p.min_qty}+ units (current ${units}). Add items and click Apply again.`;
    return '';
  },
  buildPayload(d){
    /* Bonus-kind promos (BOGO48 is the only one today) double the
       shipment: add a free line of the same SKU + same qty for every
       paid line in the cart. Shopify sees the full doubled quantity
       so the warehouse ships 96 when the rep ordered 48. The $0 price
       on the free lines means the customer's total stays unchanged.
       Filter on price>0 so re-saving an already-doubled order does
       not add free lines on top of free lines. */
    const promo = (typeof cache !== 'undefined' && cache.promotions || []).find(x => x.code === d.promo_code);
    /* Start from the cart WITHOUT any previously generated free lines, so
       re-saving a draft (or removing the promo) never stacks or strands
       them — they are rebuilt below from the paid lines every time. */
    let items = (Array.isArray(d.items) ? d.items : []).filter(i => !orders._isBonusLine(i));
    if(promo && promo.kind === 'bonus'){
      const paid = items.filter(i => Number(i.qty) > 0 && Number(i.price) > 0);
      const freeLines = paid.map(i => ({
        sku: i.sku,
        name: `${i.name} (FREE — ${promo.code})`,
        price: 0,
        qty: Number(i.qty)
      }));
      items = [...items, ...freeLines];
    }
    return {
      account_id: d.account_id, rep_id: d.rep_id, items,
      shipping: Number(d.shipping||0), tax: Number(d.tax||0), tax_label: d.tax_label,
      promo_code: d.promo_code, promo_effect: d.promo_effect, discount: Number(d.discount||0),
      payment: d.payment, status: d.status, total: Number(d.total||0),
      tax_exempt: !!d.tax_exempt
    };
  },
  async syncTaxToAccount(d){
    if(!d.account_id) return;
    const r = await sb.from('accounts').select('tax_exempt, sales_tax_license, sales_tax_state').eq('id', d.account_id).single();
    if(r.error) return;
    const cur = r.data;
    /* Fill-blanks-only semantics. The old sync silently copied every
       value from the order back to the account — if a rep unchecked
       "Tax exempt" on one order by accident, the entire account flipped
       to taxable for every future order. Instead:
         - tax_exempt is only promoted when the account is NOT currently
           tax_exempt AND the order marks it exempt (adding info).
         - sales_tax_license and sales_tax_state only fill the account's
           field if that field is currently empty.
       Confirmation-based overwrite of non-empty values is reserved for
       an explicit "Also update account" checkbox (not implemented yet;
       flag for later). */
    const patch = {};
    if(d.tax_exempt && !cur.tax_exempt) patch.tax_exempt = true;
    if(!cur.sales_tax_license && d._stl) patch.sales_tax_license = d._stl;
    if(!cur.sales_tax_state   && d._sts) patch.sales_tax_state   = d._sts;
    if(Object.keys(patch).length){
      await sb.from('accounts').update(patch).eq('id', d.account_id);
    }
  },
  /* Local shim - delegates to the global normSearch() defined at the top
     of the file. Kept so existing callers on the orders object don't need
     to be rewritten. Symbol-tolerant: 'Dans' matches 'Dan\'s', 'ACC0025'
     matches 'ACC-0025', 'cafe' matches 'café'. */
  _normalizeSearch(s){ return normSearch(s); },

  /* Live filter for the account picker on the New / Edit order modal.
     Rebuilds the <select>'s options on every keystroke — filtered from the
     cached orders._accountList — because iOS Safari doesn't reliably honor
     option.hidden. Preserves the current selection if it survives the
     filter; otherwise selects the first match (or clears + shows a
     placeholder if nothing matches). Match is normalized (curly quotes,
     dashes, diacritics all folded) and works across name / account # /
     city / email. */
  _filterAccounts(){
    const q = orders._normalizeSearch(document.getElementById('o-acc-search')?.value || '');
    const sel = document.getElementById('o-acc');
    if(!sel) return;
    const list = orders._accountList || [];
    const currentValue = sel.value;

    const words = q ? q.split(/\s+/).filter(Boolean) : [];
    const matches = !words.length ? list : list.filter(a => {
      /* Normalize the haystack the same way so curly-quote / dash / diacritic
         mismatches between the DB row and the search input never happen. */
      const hay = orders._normalizeSearch(
        (a.business_name || '') + ' ' +
        (a.billing_name || '') + ' ' +
        (a.account_number || '') + ' ' +
        (a.business_city || '') + ' ' +
        (a.email || '')
      );
      return words.every(w => hay.includes(w));
    });

    /* Rebuild the select. Preserve current selection if it survived. */
    const selectedStillPresent = matches.some(a => a.id === currentValue);
    const nextSelected = selectedStillPresent
      ? currentValue
      : (matches[0]?.id || '');
    if(!matches.length){
      sel.innerHTML = '<option value="">(no accounts match — clear the search)</option>';
    } else {
      sel.innerHTML = matches.map(a =>
        `<option value="${esc(a.id)}"${a.id===nextSelected?' selected':''}>${esc(a.account_number)} — ${esc(a.business_name||'(unnamed)')}${a.business_city?' · '+esc(a.business_city):''}</option>`
      ).join('');
    }
    /* If selection changed, refresh anything downstream (tax rate, etc.) */
    if(nextSelected !== currentValue) orders.refresh();

    const countEl = document.getElementById('o-acc-count');
    if(countEl){
      countEl.textContent = q
        ? `${matches.length} of ${list.length} match${matches.length===1?'':'es'}`
        : `${list.length} account${list.length===1?'':'s'}`;
    }
  },

  /* Grabs the button that fired the current event (if any) and disables it
     until `done` resolves. Prevents double-submit — visual signal to the rep
     that the request is in flight, and physically blocks a second click.
     Falls back gracefully if no event/button is present. */
  async _guardClick(action){
    if(orders._writing){
      ui.toast('Working on it… please wait a moment before clicking again.');
      return;
    }
    orders._writing = true;
    const btn = (typeof event !== 'undefined') ? event.target?.closest?.('button') : null;
    let prevText, prevDisabled;
    if(btn){
      prevText = btn.innerHTML; prevDisabled = btn.disabled;
      btn.disabled = true;
      btn.dataset._origHtml = prevText;
      btn.innerHTML = '⏳ Working…';
    }
    try { await action(); }
    finally {
      orders._writing = false;
      if(btn){
        btn.disabled = prevDisabled || false;
        btn.innerHTML = btn.dataset._origHtml || prevText || btn.innerHTML;
      }
    }
  },

  async saveDraft(id, isNew){
    return orders._guardClick(async () => {
      const d = orders.collect(); d.status='draft';
      const payload = orders.buildPayload(d);
      let q;
      if(isNew){
        payload.created_by = (await sb.auth.getUser()).data.user.id;
        q = await sb.from('orders').insert(payload).select().single();
      } else {
        q = await sb.from('orders').update(payload).eq('id', id).select().single();
      }
      if(q.error){ ui.err(q.error); return; }
      await orders.syncTaxToAccount(d);
      ui.closeModal(); ui.toast('Draft saved'); orders.render();
    });
  },
  async finalize(id, isNew){
    return orders._guardClick(async () => orders._finalizeInner(id, isNew));
  },
  async _finalizeInner(id, isNew){
    const d = orders.collect();
    if(!d.account_id){ ui.toast('Pick an account first'); return; }
    if(!(d.items||[]).length){ ui.toast('Add at least one item'); return; }
    /* Signature is optional — reps can capture one if the customer is
       present, but it's not required to Finalize. Shopify captures its
       own consent when the customer pays via the invoice link. */

    /* Test mode: the rep is a training/testing account. Order is marked
       complete in the CRM but never pushes to Shopify — no invoice email,
       no real Shopify draft, no real money. */
    const inTestMode = !!(cache.me && cache.me.test_mode && cache.me.role !== 'admin');

    /* Non-test orders push to Shopify. Shopify will refuse checkout ("Shipping
       not available") if the account has no complete shipping address, and the
       shipping charge silently disappears. Enforce a full City/State/ZIP up
       front so no order goes out with a broken shipping address. Admins in
       test mode skip this — nothing pushes to Shopify anyway. */
    if(!inTestMode){
      const acctRes = await sb.from('accounts')
        .select('business_name, business_street, business_address, business_city, business_state, business_zip')
        .eq('id', d.account_id).single();
      const a = acctRes.data || {};
      const hasStreet = !!(a.business_street || a.business_address);
      const missing = [];
      if(!hasStreet)      missing.push('Street address');
      if(!a.business_city)  missing.push('City');
      if(!a.business_state) missing.push('State');
      if(!a.business_zip)   missing.push('ZIP');
      if(missing.length){
        ui.modal(`
          <h3 style="margin:0 0 10px">⚠️ Shipping address incomplete</h3>
          <p style="margin:0 0 8px">Before this order can be invoiced, the account <b>${esc(a.business_name||'')}</b> needs a complete business address.</p>
          <p style="margin:0 0 8px"><b>Missing:</b> ${missing.join(', ')}</p>
          <p style="margin:0 0 12px">Fix it: open <b>Accounts</b> → this account → fill in the missing fields → <b>Save</b>. Then come back and finalize the order.</p>
          <div class="row" style="gap:8px">
            <button class="icon-btn primary" onclick="ui.closeModal();accounts.open('${esc(d.account_id).replace(/'/g,'&#39;')}')">Open account now</button>
            <button class="icon-btn ghost" onclick="ui.closeModal()">Close</button>
          </div>
        `);
        return;
      }
    }

    const sub = d.items.reduce((s,i)=>s+i.qty*i.price,0);
    const discPct = sub>0 ? (Number(d.discount)/sub*100) : 0;
    const adminFlag = discPct >= ref.highDiscPct() ? `High discount (${discPct.toFixed(1)}%) — admin will be notified.\n` : '';
    /* Account identity banner — "highlight the account" per Dan so a
       rep can't finalize against the wrong one. For non-test orders
       the account was already fetched above for the address check;
       for test-mode orders fetch it now. Native confirm() can't bold
       text, so use ALL CAPS and separator lines for visual emphasis. */
    let acctLabel = '';
    try {
      let acct = (typeof a !== 'undefined' && a && a.business_name) ? a : null;
      if(!acct){
        const r = await sb.from('accounts').select('business_name, account_number').eq('id', d.account_id).single();
        acct = r.data || null;
      } else {
        const r = await sb.from('accounts').select('account_number').eq('id', d.account_id).single();
        if(r.data?.account_number) acct = { ...acct, account_number: r.data.account_number };
      }
      if(acct){
        const num = acct.account_number ? `${acct.account_number} — ` : '';
        acctLabel = `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\nACCOUNT: ${num}${(acct.business_name || '').toUpperCase()}\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
      }
    } catch(_) { /* non-fatal — fall back to the plain confirm */ }
    const confirmText = inTestMode
      ? acctLabel + adminFlag + '🧪 TEST MODE — complete this order?\n\nOrder is marked finalized in the CRM. No Shopify draft is created. No invoice is sent. No card is charged.'
      : acctLabel + adminFlag + 'Finalize this order? This generates an order #, invoice, and charges payment.';
    if(!confirm(confirmText)) return;

    d.status='finalized';
    /* payment.authorized should only be true when the rep actually captured
       a signature (or the rep is admin, who can bypass). Setting it true
       unconditionally made the field meaningless — no signature backing on
       disputes. */
    d.payment.authorized = !!(d.payment?.signature) || auth.isAdmin();
    /* Lock in the rep's commission rate as of now, so a later rate change
       applies to future orders only (see reports._commPct). Stamped only
       when the rate is actually known to this session. */
    {
      const full = (cache.repsFull || []).find(r => r.rep_id === d.rep_id);
      const pct = (full && typeof full.commission === 'number') ? full.commission
        : ((cache.me && cache.me.rep_id === d.rep_id && typeof cache.me.commission === 'number') ? cache.me.commission : null);
      if(pct !== null) d.payment.commission_pct = pct;
    }
    const payload = orders.buildPayload(d);
    if(inTestMode) payload.is_test = true;
    let q;
    if(isNew){
      payload.created_by = (await sb.auth.getUser()).data.user.id;
      q = await sb.from('orders').insert(payload).select().single();
    } else {
      q = await sb.from('orders').update(payload).eq('id', id).select().single();
    }
    if(q.error){ ui.err(q.error); return; }
    await orders.syncTaxToAccount(d);
    /* Push to Shopify only when integration is live AND the rep is NOT in
       test mode. Test-mode reps never push to Shopify — the whole point of
       test mode is to prevent real orders from leaving the CRM. */
    if(shopify.mode() === 'live' && !inTestMode){
      /* Enroll in the retry queue BEFORE calling Shopify. If the fetch
         drops mid-flight (network hiccup, tab close, machine sleep),
         the edge function may never run — but the DB row is already
         marked pending_retry, so the poller picks it up on the next
         admin session. This is the specific safeguard against ORD-1024-
         class silent failures. */
      try {
        await sb.from('orders').update({
          shopify_push_state: 'pending_retry',
          shopify_push_next_at: new Date().toISOString(),
        }).eq('id', q.data.id);
      } catch(_) { /* non-fatal — retry poller runs on cron too */ }
      /* Attempt to push the draft to Shopify. On a Shopify "Record is
         invalid" error (usually caused by a stale/deleted customer ID),
         auto-null the stored shopify_customer_id and retry once with
         the email fallback path. Self-heals the class of failure we hit
         when a Shopify customer gets deleted or merged. */
      const pushOnce = () => shopify.call('create_draft_order', { order_id: q.data.id });
      const looksLikeInvalidCustomer = e => {
        const m = (e?.message || '').toLowerCase();
        return m.includes('record is invalid') || m.includes('customer') && m.includes('invalid');
      };
      let sr = null;
      try {
        sr = await pushOnce();
      } catch(e){
        if(looksLikeInvalidCustomer(e) && d.account_id){
          console.warn('Shopify rejected — auto-healing by nulling stored customer ID and retrying', e);
          try {
            /* Verify the update actually took (RLS could silently 0-row it
               if the account isn't owned by this rep) before retrying. */
            const upd = await sb.from('accounts').update({ shopify_customer_id: null }).eq('id', d.account_id).select('id');
            if(upd.error || !upd.data || upd.data.length === 0){
              ui.toast('Order finalized. Shopify push failed and auto-heal could not reset the customer link — ask an admin to open this account and click "Reset Shopify link".');
              console.warn('auto-heal update returned 0 rows or error:', upd.error);
            } else {
              ui.toast('Shopify link auto-reset (stale customer) — retrying push…');
              sr = await pushOnce();
            }
          } catch(retryErr){
            ui.toast('Order finalized but Shopify push failed even after auto-reset: ' + (retryErr?.message || retryErr) + '. Use "Push to Shopify" on the order to retry manually.');
            console.warn('auto-heal retry failed:', retryErr);
          }
        } else {
          ui.toast('Order finalized but Shopify push failed. Use "Push to Shopify" on the order to retry.');
          console.warn('shopify push failed:', e);
        }
      }
      if(sr){
        if(sr.invoice_url){ q.data.shopify_invoice_url = sr.invoice_url; }
        if(sr.invoice_sent){
          ui.toast('Order finalized. Shopify has emailed the invoice to the customer.');
        } else if(sr.invoice_send_error){
          ui.toast('Order finalized + draft created, but invoice email failed: ' + sr.invoice_send_error);
        } else {
          ui.toast('Order finalized + Shopify draft created. Invoice link ready.');
        }
      }
    } else if(inTestMode){
      ui.toast('Test order saved — no Shopify draft created.');
    }
    ui.closeModal();
    invoice.show(q.data);
    dashboard.render(); orders.render();
  },
  async pushToShopify(id){
    return orders._guardClick(async () => orders._pushToShopifyInner(id));
  },

  /* Re-send the invoice on an ALREADY-pushed order. Shows an in-CRM
     confirmation modal first — the whole point is to avoid the duplicate
     drafts + duplicate invoice emails class of bug. On confirm, calls the
     Edge Function with force_resend:true which skips the create-draft
     step (order.shopify_draft_order_id already exists) and just re-fires
     the send_invoice email to the same draft. NO new draft, NO duplicate.
     The rep can edit the destination email — the SAME invoice link goes
     to whichever address they type. */
  async resendInvoice(id){
    /* Catch any early throw (auth session issue, DOM race, etc.) so the
       fire-and-forget onclick caller doesn't produce a silent unhandled
       promise rejection — the rep sees a visible error instead. */
    try { return await orders._resendInvoiceBody(id); }
    catch(e){
      console.error('[resendInvoice]', e);
      alert('Could not open the Re-send dialog: ' + (e?.message || e));
    }
  },
  async _resendInvoiceBody(id){
    /* Pre-fill the email input with the account's primary email, looked
       up by the id argument. Reading orders._draft would misfire if the
       user had just opened a different order's modal — the pre-fill
       could show the wrong account's email and a one-click send could
       hit the wrong recipient. */
    let defaultEmail = '';
    try {
      const or = await sb.from('orders').select('account_id').eq('id', id).single();
      const acctId = or.data?.account_id;
      if(acctId){
        const ar = await sb.from('accounts').select('email').eq('id', acctId).single();
        defaultEmail = ar.data?.email || '';
      }
    } catch(_){ /* non-fatal — rep can type the address */ }
    const safeId = esc(id);
    ui.modal(`
      <h3>📧 Re-send invoice?</h3>
      <p style="margin:0 0 10px">The invoice for this order was already emailed to the customer when it was finalized.</p>
      <p style="margin:0 0 10px"><b>Only re-send if the customer says they never received it</b>, or you need to send the same invoice to a different person at the account (billing contact, assistant, etc.).</p>
      <p class="muted" style="font-size:12px;margin:0 0 12px">
        This will send the SAME invoice link to the email below. It will NOT create a duplicate Shopify draft.
      </p>
      <div style="margin:12px 0">
        <label for="resend-to" style="display:block;font-size:12px;margin-bottom:4px">Send to</label>
        <input id="resend-to" type="email" value="${esc(defaultEmail)}" placeholder="billing@example.com" style="width:100%" autofocus
               onkeydown="if(event.key==='Enter'){event.preventDefault();orders._submitResend('${safeId}')}"/>
      </div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
        <div class="grow"></div>
        <button class="icon-btn primary" onclick="orders._submitResend('${safeId}')">Yes, re-send</button>
      </div>
    `);
    /* autofocus is unreliable when the modal appends asynchronously —
       belt-and-braces focus on the next frame. */
    requestAnimationFrame(() => { const el = document.getElementById('resend-to'); if(el){ el.focus(); el.select(); } });
  },

  /* Pull the email out of the modal, validate shape, close modal, fire. */
  _submitResend(id){
    const el = document.getElementById('resend-to');
    const email = (el?.value || '').trim();
    if(!email || !EMAIL_RE.test(email)){
      alert('Enter a valid email address to send the invoice to.');
      el?.focus();
      return;
    }
    ui.closeModal();
    orders._doResendInvoice(id, email);
  },

  async _doResendInvoice(id, overrideTo){
    return orders._guardClick(async () => {
      /* Track exactly what happened so we can reopen the order modal with
         a persistent banner instead of a fleeting toast that vanishes right
         after the confirm dialog closed. */
      let outcome = null;
      try {
        const r = await shopify.call('create_draft_order', {
          order_id: id,
          force_resend: true,
          ...(overrideTo ? { override_to: overrideTo } : {}),
        });
        console.log('[resend invoice] Edge Function response:', r);
        const sentWhere = r.sent_to ? ` to ${r.sent_to}` : '';
        if(r.invoice_sent){
          outcome = { ok: true, msg: `Invoice re-sent${sentWhere}. The recipient should receive it in the next few minutes. Check spam if it doesn't arrive within 15 minutes.` };
        } else if(r.invoice_send_error){
          outcome = { ok: false, msg: 'Re-send failed: ' + r.invoice_send_error };
        } else if(!r.resent){
          outcome = { ok: false, msg: 'Re-send action not yet available on the Edge Function. Redeploy shopify-sync/index.ts on Supabase and try again.' };
        } else {
          outcome = { ok: true, msg: `Re-send accepted by Shopify${sentWhere} — the invoice should arrive shortly.` };
        }
      } catch(e){
        console.error('[resend invoice] threw:', e);
        outcome = { ok: false, msg: 'Re-send failed: ' + (e?.message || String(e)) };
      }
      /* Reopen the SAME order detail so the rep isn't dumped on the general
         orders list. Attach a persistent banner at the top showing what
         happened — much harder to miss than a toast. */
      orders._pendingResendNotice = outcome;
      try { await orders.open(id, false); } catch(_) {}
    });
  },
  async _pushToShopifyInner(id){
    if(shopify.mode() !== 'live'){ ui.toast('Shopify integration is off. Enable it in config.js first.'); return; }
    /* Verify this order isn't marked as a test order before touching Shopify.
       The Finalize button hides for test-mode reps, but an admin viewing the
       same order sees the Push button — without this gate an admin could
       push a rep's test order and generate a real invoice. */
    const chk = await sb.from('orders').select('is_test, account_id, status').eq('id', id).single();
    if(chk.data?.is_test === true){
      alert('This order is marked TEST. Cannot push to Shopify — test orders must never reach production.');
      return;
    }
    /* Same shipping-address gate as finalize. Without a full address Shopify
       returns 'Record is invalid' or checkout fails with 'Shipping not available'. */
    if(chk.data?.account_id){
      const acctRes = await sb.from('accounts')
        .select('business_name, business_street, business_address, business_city, business_state, business_zip')
        .eq('id', chk.data.account_id).single();
      const a = acctRes.data || {};
      const missing = [];
      if(!(a.business_street || a.business_address)) missing.push('Street address');
      if(!a.business_city)  missing.push('City');
      if(!a.business_state) missing.push('State');
      if(!a.business_zip)   missing.push('ZIP');
      if(missing.length){
        alert(`Cannot push to Shopify: ${a.business_name||'account'} is missing ${missing.join(', ')}.\n\nOpen the account and fill in the missing fields, then try again.`);
        return;
      }
    }
    ui.busy(true);
    try {
      const r = await shopify.call('create_draft_order', { order_id: id });
      const msg = r.already_linked
        ? 'Order already linked to Shopify draft.'
        : `Shopify draft created${r.invoice_url ? '. Invoice link ready.' : '.'}`;
      ui.toast(msg);
      const safeUrl = safeShopifyUrl(r.invoice_url);
      if(safeUrl){
        if(confirm(msg + '\n\nOpen the Shopify invoice link now?')){
          window.open(safeUrl, '_blank', 'noopener');
        }
      }
      orders.render();
      /* If the order detail modal is still open on this order, re-open it so
         the freshly-populated Shopify badge/invoice link is visible without
         a manual close/reopen. */
      const modalOpen = document.getElementById('modal-back')?.classList.contains('show');
      if(modalOpen && orders._draft && orders._draft.id === id){
        try { await orders.open(id, false); } catch(_){}
      }
    } catch(e){ ui.err(e); }
    ui.busy(false);
  },
  async remove(id){
    /* Local guard: RLS only allows deleting drafts. Show the reason up front
       rather than silently no-op when the delete hits the DB. */
    if(orders._draft && orders._draft.id === id && orders._draft.status !== 'draft'){
      alert('Only draft orders can be deleted. This one is ' + orders._draft.status + '.');
      return;
    }
    if(!confirm('Delete this order? Any linked Shopify draft will become orphaned unless you also delete it in Shopify.')) return;
    const r = await sb.from('orders').delete().eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    if(!r.data || r.data.length === 0){
      alert('Delete did not go through — the database blocked it. Likely because the order isn\'t a draft, or it belongs to another rep.');
      return;
    }
    ui.closeModal(); ui.toast('Deleted'); orders.render();
  },

  /* ---------- SHOPIFY PUSH RETRY QUEUE ----------
     Client-driven retry loop that survives client crashes: any admin
     signed in polls every 60 s, atomically claims a batch via the
     shopify_claim_retry_batch RPC (SKIP LOCKED, so parallel admins
     don't race), and calls the edge function for each. On success the
     edge function's markSucceeded/markFailed set the terminal state.
     Duplicate-safe because the edge function's adopt-orphaned-draft
     step catches "first attempt reached Shopify but CRM missed the
     response" and reuses the existing draft. */
  _retryPollTimer: null,
  _paymentPollTimer: null,
  _startRetryPoll(){
    /* Retry queue is admin-only — it drains failed pushes across every
       rep's orders and needs elevated visibility. */
    if(auth.isAdmin() && !orders._retryPollTimer){
      orders._retryPollTimer = setInterval(() => orders._processRetryQueue(), 60_000);
      setTimeout(() => orders._processRetryQueue(), 5000);
    }

    /* Payment-status poll runs for everyone. Admin syncs every pending
       order in the CRM; a rep's session syncs only their own pending
       orders (RLS filters the .select and the edge function rejects any
       get_order_status against another rep's row). Same 15-min cadence.
       First run fires at sign-in so the paid-orders banner shows a fresh
       picture on open. */
    if(orders._paymentPollTimer) return;
    orders._paymentPollTimer = setInterval(() => orders._autoSyncPayments(), 15 * 60 * 1000);
    orders._autoSyncPayments().then(() => orders._refreshPaidBanner()).catch(()=>{});
  },
  _stopRetryPoll(){
    if(orders._retryPollTimer){ clearInterval(orders._retryPollTimer); orders._retryPollTimer = null; }
    if(orders._paymentPollTimer){ clearInterval(orders._paymentPollTimer); orders._paymentPollTimer = null; }
  },

  /* Silent version of syncPendingPayments — no confirm dialog, no result
     modal, just runs in the background. Logs to console only. Skips if
     nothing pending so we don't hit Shopify for no reason. */
  async _autoSyncPayments(){
    /* Runs for both admin and reps. RLS on the .select below restricts
       the loop to the caller's own pending orders. */
    if(shopify.mode() !== 'live') return;
    try {
      const pending = await sb.from('orders')
        .select('id, order_number, shopify_status')
        .in('shopify_status', ['draft', 'invoice_sent'])
        .not('is_test', 'is', true)
        .not('shopify_draft_order_id', 'is', null)
        .limit(50);
      if(pending.error || !pending.data || !pending.data.length) return;
      let promoted = 0;
      for(const ord of pending.data){
        const before = ord.shopify_status;
        try {
          await shopify.call('get_order_status', { order_id: ord.id });
          const after = await sb.from('orders').select('shopify_status').eq('id', ord.id).single();
          if(after.data?.shopify_status !== before) promoted++;
        } catch(_){}
        await new Promise(r => setTimeout(r, 400));
      }
      if(promoted > 0){
        console.log(`[auto-sync-payments] ${promoted} order(s) advanced.`);
        /* If admin is looking at Reports right now, refresh it. */
        if(!document.getElementById('view-reports')?.classList.contains('hide')){
          try { reports.run && reports.run(); } catch(_){}
        }
      }
    } catch(e){
      console.warn('[auto-sync-payments] failed:', e?.message || e);
    }
  },
  async _processRetryQueue(){
    if(!auth.isAdmin()) return;
    try {
      const claim = await sb.rpc('shopify_claim_retry_batch', { batch_size: 5 });
      if(claim.error || !claim.data || !claim.data.length){
        orders._refreshPendingBanner();
        return;
      }
      for(const row of claim.data){
        try {
          const res = await shopify.call('create_draft_order', { order_id: row.out_order_id });
          /* Client-side fallback marker in case the deployed edge function
             is pre-v90 (no markSucceeded/markFailed). Safe when the new
             version is deployed too — the edge function already set state
             to succeeded, this is a no-op. */
          /* Only mark succeeded if the Edge Function returned a concrete
             draft id. ORD-1044-class bug: without this check, an edge
             function response of {already_linked:true} with no draft id
             would set succeeded locally and leave shopify_draft_order_id
             null — the order then disappears from the retry queue AND
             never shows up in Shopify. */
          const hasDraft = res && (res.shopify_draft_order_id || res.shopify_order_id);
          if(res && (res.created || res.already_linked || res.adopted) && hasDraft){
            try {
              await sb.from('orders').update({
                shopify_push_state: 'succeeded',
                shopify_push_next_at: null,
                shopify_push_locked_until: null,
                shopify_push_last_error: null
              }).eq('id', row.out_order_id);
            } catch(_){}
          }
        } catch(e){
          console.warn(`[retry] push failed for ${row.out_order_number}:`, e?.message || e);
          /* Same fallback for the failure path — schedule the next retry
             client-side so the queue keeps moving even without the new
             edge function. Backoff mirrors the SQL helper. */
          try {
            const attempts = Number(row.out_attempts || 0) + 1;
            const delayMin = attempts <= 1 ? 1 : attempts === 2 ? 5 : attempts === 3 ? 15 : attempts <= 24 ? 60 : null;
            const nextAt = delayMin ? new Date(Date.now() + delayMin*60000).toISOString() : null;
            const state = delayMin ? 'pending_retry' : 'failed_permanent';
            await sb.from('orders').update({
              shopify_push_state: state,
              shopify_push_next_at: nextAt,
              shopify_push_locked_until: null,
              shopify_push_attempts: attempts,
              shopify_push_last_error: String(e?.message || e).slice(0, 500)
            }).eq('id', row.out_order_id);
          } catch(_){}
        }
        /* Small delay so we don't hammer Shopify or the edge function
           in tight succession — Shopify's REST API is rate-limited. */
        await new Promise(r => setTimeout(r, 800));
      }
      orders._refreshPendingBanner();
    } catch(e){
      console.warn('[retry] queue processing failed:', e?.message || e);
    }
  },
  async retryAllPending(){
    if(!auth.isAdmin()){ ui.toast('Retry queue is admin-only.'); return; }
    ui.busy(true);
    try {
      /* Zero the next_at on every pending row so the batch below picks
         them all up regardless of backoff timing. */
      await sb.rpc('admin_run_sql', {
        sql_text: "UPDATE orders SET shopify_push_next_at = now() WHERE shopify_push_state IN ('pending_retry','failed_permanent') AND is_test = false"
      });
      /* Now drain the queue in successive batches until it's empty. */
      let drained = 0;
      for(let i = 0; i < 20; i++){
        const claim = await sb.rpc('shopify_claim_retry_batch', { batch_size: 10 });
        if(claim.error || !claim.data || !claim.data.length) break;
        for(const row of claim.data){
          try {
            /* shopify_claim_retry_batch returns out_order_id /
               out_order_number (see _processRetryQueue). Was reading
               row.order_id / row.order_number which are always
               undefined — the Edge Function then 400'd on undefined
               order_id and the toast still said "N orders processed"
               while zero were actually retried. */
            await shopify.call('create_draft_order', { order_id: row.out_order_id });
            drained++;
          } catch(e){
            console.warn(`[manual retry] push failed for ${row.out_order_number}:`, e?.message || e);
          }
          await new Promise(r => setTimeout(r, 800));
        }
      }
      ui.toast(`Retry pass complete — ${drained} order${drained===1?'':'s'} processed.`);
      orders._refreshPendingBanner();
      if(!document.getElementById('view-orders').classList.contains('hide')) orders.render();
    } finally {
      ui.busy(false);
    }
  },
  /* Pull the current payment status from Shopify for every finalized
     order the CRM still thinks is 'draft' or 'invoice_sent'. Belt-and-
     suspenders for webhook drop-outs — Shopify's REST answer is the
     source of truth. Iterates client-side using the existing edge-
     function per-order action so no edge redeploy is required to use it;
     switches to the bulk sync_pending_payments action automatically once
     Dan redeploys shopify-sync (see supabase/functions/shopify-sync/
     index.ts syncPendingPayments — same logic, no per-order round trip). */
  async syncPendingPayments(){
    if(!auth.isAdmin()){ ui.toast('Sync payments is admin-only.'); return; }
    if(shopify.mode() !== 'live'){ ui.toast('Shopify integration is not live — nothing to sync.'); return; }
    if(!confirm('Ask Shopify for the current payment/fulfillment status of every unpaid CRM order?\n\nThis is safe — it only reads, never writes to Shopify — but it may take ~1 second per order to respect rate limits.')) return;

    ui.busy(true);
    /* Try the bulk edge-function action first. If it comes back
       "Unknown action" (edge function pre-deploy), fall back to the
       per-order loop below. */
    let bulk = null;
    try {
      bulk = await shopify.call('sync_pending_payments', { max: 200 });
    } catch(e){
      const msg = String(e?.message || e || '');
      if(!/unknown action/i.test(msg)){
        /* Different failure — surface it. */
        ui.busy(false);
        ui.err(new Error('Bulk sync failed: ' + msg));
        return;
      }
      /* else fall through to client-side loop */
    }
    if(bulk){
      ui.busy(false);
      orders._renderSyncResult(bulk);
      return;
    }

    /* Fallback: fetch pending orders and hit get_order_status one by one. */
    const pending = await sb.from('orders')
      .select('id, order_number, shopify_status')
      .in('shopify_status', ['draft', 'invoice_sent'])
      .not('is_test', 'is', true)
      .not('shopify_draft_order_id', 'is', null)
      .order('finalized_at', { ascending: true });
    if(pending.error){ ui.busy(false); ui.err(pending.error); return; }
    const list = pending.data || [];
    if(!list.length){ ui.busy(false); ui.toast('Nothing to sync — no pending orders.'); return; }

    let promoted = 0, unchanged = 0, failed = 0;
    const changes = [];
    for(const ord of list){
      const before = ord.shopify_status;
      try {
        await shopify.call('get_order_status', { order_id: ord.id });
        const after = await sb.from('orders').select('shopify_status').eq('id', ord.id).single();
        const now = after.data?.shopify_status;
        if(now !== before){ promoted++; changes.push({ order_number: ord.order_number, from: before, to: now }); }
        else unchanged++;
      } catch(e){
        failed++;
        console.warn(`sync pending ${ord.order_number} failed:`, e?.message || e);
      }
      /* Small delay so Shopify's REST rate limit doesn't shake off the tail. */
      await new Promise(r => setTimeout(r, 350));
    }
    ui.busy(false);
    orders._renderSyncResult({ scanned: list.length, promoted, unchanged, failed, changes });
  },

  _renderSyncResult(r){
    const changeList = (r.changes || []).slice(0, 30).map(c => `<li>${esc(c.order_number)}: ${esc(c.from||'(null)')} → <b>${esc(c.to||'(null)')}</b></li>`).join('');
    ui.modal(`
      <h3>Payment sync complete</h3>
      <p>${r.scanned} order${r.scanned===1?'':'s'} checked with Shopify.</p>
      <ul style="margin:8px 0;padding-left:20px;font-size:14px">
        <li><b>${r.promoted}</b> updated (payment/fulfillment status advanced)</li>
        <li>${r.unchanged} still pending in Shopify (customer hasn't paid yet)</li>
        ${r.failed ? `<li style="color:var(--danger,#c0392b)">${r.failed} failed — see console</li>` : ''}
      </ul>
      ${changeList ? `<div style="margin-top:10px"><b>Changes:</b><ul style="margin:4px 0;padding-left:20px;font-size:13px;max-height:280px;overflow:auto">${changeList}</ul></div>` : ''}
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="ui.closeModal(); if(typeof reports!=='undefined') reports.run()">Re-run report</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Close</button>
      </div>
    `);
    orders.render && orders.render();
    dashboard.render && dashboard.render();
  },

  async _refreshPendingBanner(){
    const banner = document.getElementById('pending-push-banner');
    if(!banner || !auth.isAdmin()){
      if(banner) banner.classList.add('hide');
      return;
    }
    try {
      const r = await sb.rpc('shopify_pending_push_count');
      if(r.error){ banner.classList.add('hide'); return; }
      const n = Number(r.data || 0);
      const countEl = document.getElementById('pending-push-count');
      if(n === 0){ banner.classList.add('hide'); return; }
      banner.classList.remove('hide');
      if(countEl) countEl.textContent = String(n);
    } catch(_){ banner.classList.add('hide'); }
  },

  /* Paid-orders banner. Shows finalized non-test orders whose
     shopify_status is 'paid' but the current user hasn't dismissed the
     notification yet. Reps see only their own orders (filtered by
     rep_id AND enforced by RLS). Admin sees every rep's paid orders.
     Cleared by _dismissPaidNotifications. */
  async _refreshPaidBanner(){
    const banner = document.getElementById('paid-orders-banner');
    if(!banner) return;
    try {
      const list = await orders._loadUnnotifiedPaidOrders();
      if(!list.length){ banner.classList.add('hide'); return; }
      const countEl = document.getElementById('paid-orders-count');
      const detailEl = document.getElementById('paid-orders-detail');
      if(countEl) countEl.textContent = String(list.length);
      if(detailEl) detailEl.textContent = list.length === 1 ? 'New payment since your last visit' : 'New payments since your last visit';
      banner.classList.remove('hide');
    } catch(_){ banner.classList.add('hide'); }
  },

  async _loadUnnotifiedPaidOrders(){
    /* Admin: every rep's paid orders. Rep: only their own (filtered by
       rep_id AND enforced by RLS). */
    let q = sb.from('orders')
      .select('id, order_number, total, shipping, tax, rep_id, placed_at, account:accounts(business_name)')
      .eq('shopify_status', 'paid')
      .eq('status', 'finalized')
      .not('is_test','is', true)
      .is('paid_notified_at', null);
    if(!auth.isAdmin()){
      const rid = auth.repId();
      if(!rid) return [];
      q = q.eq('rep_id', rid);
    }
    const r = await q.order('placed_at', { ascending: false }).limit(100);
    if(r.error) return [];
    return r.data || [];
  },

  async showPaidNotifications(){
    const list = await orders._loadUnnotifiedPaidOrders();
    if(!list.length){ ui.toast('Nothing to show.'); return; }
    const isAdminView = auth.isAdmin();
    const repNameFor = (rid) => {
      const r = (cache.reps || []).find(x => x.rep_id === rid);
      return r?.name || rid || '(unassigned)';
    };
    const rows = list.map(o => {
      const acct = o.account?.business_name || '(no account)';
      const repTag = isAdminView ? ` · ${esc(repNameFor(o.rep_id))}` : '';
      return `<div class="list-item"><div class="grow"><div class="title">${esc(o.order_number)} · ${esc(acct)}${repTag}</div><div class="meta">${o.placed_at?.slice(0,10) || ''}</div></div></div>`;
    }).join('');
    ui.modal(`
      <h3>🎉 ${list.length} payment${list.length===1?'':'s'} landed</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">Every order below just moved to 'paid' in Shopify.</p>
      ${rows}
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="orders.dismissPaidNotifications()">Got it — dismiss all</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Keep the banner up</button>
      </div>
    `);
  },

  async dismissPaidNotifications(){
    const list = await orders._loadUnnotifiedPaidOrders();
    if(!list.length){ ui.toast('Nothing to dismiss.'); ui.closeModal(); return; }
    const ids = list.map(o => o.id);
    const r = await sb.from('orders')
      .update({ paid_notified_at: new Date().toISOString() })
      .in('id', ids);
    if(r.error){ ui.err(r.error); return; }
    ui.closeModal();
    ui.toast(`Dismissed ${list.length} notification${list.length===1?'':'s'}.`);
    orders._refreshPaidBanner();
  }
};

/* ---------- SIGNATURE PAD ----------
   Canvas-based signature capture. Modal-driven; returns a data URL on confirm.
*/
const sigpad = {
  _resolve:null, _drawn:false,
  open(context){
    return new Promise(resolve=>{
      sigpad._resolve = resolve; sigpad._drawn = false;
      const customer = esc(context.customer || 'the cardholder');
      const method = esc(context.method || 'card');
      const last4 = esc(context.last4 || '____');
      const amount = esc(context.amount || 'the order total');
      const co = ref.company();
      ui.modal2(`
        <h3>Credit card authorization</h3>
        <p class="muted" style="font-size:13px;margin:0 0 12px">
          By signing below, <b>${customer}</b> authorizes ${esc(co.name||'The Reflect Co')} to charge ${method} ending in ${last4} for <b>${amount}</b> on ${new Date().toLocaleDateString()}. All sales final.
        </p>
        <div style="background:white;border:1px solid var(--line-strong);border-radius:8px;padding:6px">
          <canvas id="sig-canvas" width="900" height="240" style="display:block;width:100%;height:200px;touch-action:none;background:white;border-radius:4px;cursor:crosshair"></canvas>
          <div class="muted" style="font-size:11px;text-align:center;padding:4px 0;color:#666">Sign above with your finger or trackpad</div>
        </div>
        <div class="row" style="gap:8px;margin-top:10px">
          <button class="icon-btn ghost" onclick="sigpad.clear()">Clear</button>
          <div class="grow"></div>
          <button class="icon-btn" onclick="sigpad.cancel()">Cancel</button>
          <button class="icon-btn primary" onclick="sigpad.confirm()">I authorize</button>
        </div>
      `);
      sigpad._init();
    });
  },
  _init(){
    const c = document.getElementById('sig-canvas'); if(!c) return;
    const ctx = c.getContext('2d');
    ctx.lineWidth = 2.5; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#000';
    ctx.fillStyle = '#fff'; ctx.fillRect(0,0,c.width,c.height);
    let drawing = false;
    const pos = e => {
      const r = c.getBoundingClientRect();
      return { x: (e.clientX - r.left) * (c.width/r.width), y: (e.clientY - r.top) * (c.height/r.height) };
    };
    c.addEventListener('pointerdown', e=>{
      drawing = true; c.setPointerCapture(e.pointerId);
      const { x,y } = pos(e);
      ctx.beginPath(); ctx.moveTo(x,y);
    });
    c.addEventListener('pointermove', e=>{
      if(!drawing) return;
      const { x,y } = pos(e);
      ctx.lineTo(x,y); ctx.stroke();
      sigpad._drawn = true;
    });
    const stop = ()=> drawing = false;
    c.addEventListener('pointerup', stop);
    c.addEventListener('pointerleave', stop);
    c.addEventListener('pointercancel', stop);
  },
  clear(){
    const c = document.getElementById('sig-canvas'); if(!c) return;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0,0,c.width,c.height);
    sigpad._drawn = false;
  },
  confirm(){
    if(!sigpad._drawn){ ui.toast('Please sign before authorizing'); return; }
    const c = document.getElementById('sig-canvas');
    const dataUrl = c.toDataURL('image/png');
    ui.closeModal2();
    if(sigpad._resolve){ const r = sigpad._resolve; sigpad._resolve = null; r({ signed:true, dataUrl, signedAt:new Date().toISOString() }); }
  },
  cancel(){
    ui.closeModal2();
    if(sigpad._resolve){ const r = sigpad._resolve; sigpad._resolve = null; r({ signed:false }); }
  }
};

/* ---------- INVOICE ---------- */
const invoice = {
  async show(o){
    const accR = await sb.from('accounts').select('*').eq('id', o.account_id).single();
    const acc = accR.data || {};
    const rep = cache.reps.find(r=>r.rep_id===o.rep_id);
    const items = o.items || [];
    const sub = items.reduce((s,i)=>s+i.qty*i.price,0);
    const co = ref.company();
    ui.modal(`
      <h3>Invoice · ${esc(o.order_number||'(draft)')}</h3>
      <div class="muted" style="margin-bottom:8px">${new Date(o.placed_at).toLocaleString()} · Rep ${esc(rep?.name||o.rep_id||'')}</div>
      <div class="grid-2">
        <div><b>Bill to</b><br>${esc(acc.billing_name||'')}<br>${esc(acc.business_name||'')}<br>${esc(acc.billing_address||'')}<br>${esc(acc.email||'')}</div>
        <div><b>From</b><br>${esc(co.name||'')}<br>${esc(co.address||'')}<br>${esc(co.website||'')}</div>
      </div>
      <div class="table-wrap" style="margin-top:10px">
        <table><tr><th>SKU</th><th>Item</th><th>Qty</th><th>Price</th><th>Line</th></tr>
          ${items.map(i=>`<tr><td>${esc(i.sku)}</td><td>${esc(i.name)}</td><td>${i.qty}</td><td>${fmt$(i.price)}</td><td>${fmt$(i.qty*i.price)}</td></tr>`).join('')}
        </table>
      </div>
      <div style="margin-top:10px">
        <div>Subtotal: ${fmt$(sub)}</div>
        ${o.discount?`<div>Discount (${esc(o.promo_code)}): -${fmt$(o.discount)}</div>`:''}
        <div>Shipping: ${fmt$(o.shipping)}</div>
        <div>Tax (${esc(o.tax_label||'')}): ${fmt$(o.tax)}</div>
        <div style="font-size:18px;margin-top:4px"><b>Total: ${fmt$(o.total)}</b></div>
      </div>
      <div class="muted" style="font-size:12px;margin-top:8px">Payment: ${esc(o.payment?.method||'')} ${o.payment?.last4?'····'+esc(o.payment.last4):''}<br>Tracking will be emailed to ${esc(acc.email||'the account')} when shipped.</div>
      ${safeSignature(o.payment?.signature) ? `
        <div style="margin-top:10px">
          <div class="muted" style="font-size:11px;margin-bottom:4px">Authorization signature</div>
          <div style="background:white;border:1px solid var(--line);border-radius:6px;padding:4px;max-width:320px">
            <img src="${safeSignature(o.payment.signature)}" style="display:block;width:100%;max-height:80px;object-fit:contain"/>
          </div>
          <div class="muted" style="font-size:11px;margin-top:2px">Signed ${o.payment.signed_at ? new Date(o.payment.signed_at).toLocaleString() : ''}</div>
        </div>` : ''}
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="icon-btn primary" onclick="window.print()">Print / Save PDF</button>
        <button class="icon-btn" onclick="ui.closeModal()">Done</button>
      </div>
    `);
  }
};

/* ---------- PROMOTIONS (admin) ---------- */
const promos = {
  async refresh(){
    const { data, error } = await sb.from('promotions').select('*').order('code');
    if(error){ ui.err(error); return; }
    cache.promotions = data || [];
  },
  async render(){
    await promos.refresh();
    const wrap = document.getElementById('promo-list');
    if(!cache.promotions.length){ wrap.innerHTML='<div class="muted">No promotions.</div>'; return; }
    wrap.innerHTML = cache.promotions.map(p=>`
      <div class="list-item">
        <div class="grow">
          <div class="title">${esc(p.code)} <span class="badge ${p.active?'ok':'err'}">${p.active?'active':'off'}</span> <span class="badge info">${esc(p.kind)}</span></div>
          <div class="meta">${esc(p.perks||'')} · min ${p.min_qty||0} units${p.kind==='percent'?` · ${p.value}% off`:''}</div>
        </div>
        <button class="icon-btn" onclick="promos.open('${p.id}')">Edit</button>
      </div>
    `).join('');
  },
  openNew(){ promos.open(null) },
  open(id){
    const p = id ? cache.promotions.find(x=>x.id===id) : null;
    const isNew = !p;
    const promo = p || { code:'', kind:'percent', value:10, perks:'', min_qty:0, active:true };
    ui.modal(`
      <h3>${isNew?'New promotion':'Edit promotion'}</h3>
      <div class="grid-2">
        <div><label>Code</label><input id="p-code" value="${esc(promo.code)}"/></div>
        <div><label>Kind</label>
          <select id="p-kind">
            ${['percent','shipping','bonus','access'].map(k=>`<option ${promo.kind===k?'selected':''}>${k}</option>`).join('')}
          </select>
        </div>
        <div><label>Percent (if % off)</label><input id="p-val" type="number" step="0.1" value="${promo.value||0}"/></div>
        <div><label>Min units</label><input id="p-min" type="number" step="1" value="${promo.min_qty||0}"/></div>
        <div style="grid-column:1/-1"><label>Perk description</label><input id="p-perk" value="${esc(promo.perks||'')}"/></div>
        <div><label>Status</label>
          <select id="p-act"><option value="true" ${promo.active?'selected':''}>Active</option><option value="false" ${!promo.active?'selected':''}>Inactive</option></select>
        </div>
      </div>
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="icon-btn primary" onclick="promos.save('${promo.id||''}', ${isNew})">Save</button>
        ${!isNew?`<button class="icon-btn danger" onclick="promos.remove('${promo.id}')">Delete</button>`:''}
        <button class="icon-btn ghost" onclick="ui.closeModal()">Close</button>
      </div>
    `);
  },
  async save(id, isNew){
    const get = i => document.getElementById(i).value;
    const payload = {
      code: get('p-code').trim().toUpperCase(),
      kind: get('p-kind'),
      value: parseFloat(get('p-val')||'0'),
      min_qty: parseInt(get('p-min')||'0',10),
      perks: get('p-perk'),
      active: get('p-act')==='true'
    };
    const q = isNew
      ? await sb.from('promotions').insert(payload).select().single()
      : await sb.from('promotions').update(payload).eq('id', id).select().single();
    if(q.error){ ui.err(q.error); return; }
    ui.closeModal(); promos.render();
  },
  async remove(id){
    if(!confirm('Delete promotion?')) return;
    const r = await sb.from('promotions').delete().eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    if(!r.data || r.data.length === 0){
      alert('Delete did not go through. Promotions are admin-only — confirm your role is admin.');
      return;
    }
    ui.closeModal(); promos.render();
  }
};

/* ---------- REPORTS ---------- */
const reports = {
  _mode: 'standard',  /* or 'yoy' */
  setActivePreset(preset){
    const wrap = document.getElementById('rep-presets'); if(!wrap) return;
    wrap.querySelectorAll('button[data-preset]').forEach(b => {
      b.classList.toggle('active-preset', b.dataset.preset === preset);
    });
  },
  setRange(preset){
    /* "Now" is today's date in the business timezone (Denver), and dates
       are formatted from their own calendar parts — not via UTC, which
       rolled every preset forward a day each evening. */
    const d = tz.todayDate();
    const iso = x => tz.fmtLocal(x);
    const monStart = (yr, mo) => new Date(yr, mo, 1);
    const monEnd   = (yr, mo) => new Date(yr, mo+1, 0);
    let from, to;
    reports._mode = 'standard';
    switch(preset){
      case 'today':       from = to = iso(d); break;
      case 'week': {
        const dow = d.getDay() || 7; /* Mon=1..Sun=7 */
        const mon = new Date(d); mon.setDate(d.getDate() - (dow-1));
        from = iso(mon); to = iso(d); break;
      }
      case 'month':       from = iso(monStart(d.getFullYear(), d.getMonth())); to = iso(d); break;
      case 'lastmonth':   from = iso(monStart(d.getFullYear(), d.getMonth()-1));
                          to   = iso(monEnd  (d.getFullYear(), d.getMonth()-1)); break;
      case 'quarter': {
        const q = Math.floor(d.getMonth()/3);
        from = iso(monStart(d.getFullYear(), q*3)); to = iso(d); break;
      }
      case 'lastquarter': {
        const q = Math.floor(d.getMonth()/3) - 1;
        const yr = q < 0 ? d.getFullYear()-1 : d.getFullYear();
        const qm = q < 0 ? 9 : q*3;
        from = iso(monStart(yr, qm)); to = iso(monEnd(yr, qm+2)); break;
      }
      case 'ytd':         from = iso(monStart(d.getFullYear(), 0));  to = iso(d); break;
      case 'yoy':
        reports._mode = 'yoy';
        from = iso(monStart(d.getFullYear(), 0));  to = iso(d); break;
      case 'all': {
        /* "All time" = from the relevant person's start date (when they joined the company),
           not the literal beginning of time. */
        let startISO = null;
        if(!auth.isAdmin()){
          /* Rep view: their own join date */
          startISO = cache.me?.created_at;
        } else {
          /* Admin view: if a rep filter is set, use that rep's join date.
             Otherwise use the earliest rep on the team (effective company history). */
          const repFilter = document.getElementById('rep-rep')?.value;
          if(repFilter){
            const profile = cache.reps.find(r => r.rep_id === repFilter);
            startISO = profile?.created_at;
          } else {
            startISO = cache.reps.reduce((min, r) => {
              if(!r.created_at) return min;
              return (!min || r.created_at < min) ? r.created_at : min;
            }, null);
          }
        }
        from = startISO ? iso(new Date(startISO)) : '2000-01-01';
        to = iso(d);
        break;
      }
      default: return;
    }
    document.getElementById('rep-from').value = from;
    document.getElementById('rep-to').value = to;
    reports.setActivePreset(preset);
    reports.run();
  },
  async init(){
    document.getElementById('rep-from').value = startOfMonth();
    document.getElementById('rep-to').value = todayISO();
    reports.setActivePreset('month');
    /* Clear active preset if user manually edits either date */
    ['rep-from','rep-to'].forEach(id => {
      const el = document.getElementById(id);
      if(el && !el._presetClearBound){
        el.addEventListener('change', () => reports.setActivePreset(null));
        el._presetClearBound = true;
      }
    });
    /* When admin changes rep filter, re-apply the active preset (so "All time" recomputes for the picked rep's join date) */
    const repSel2 = document.getElementById('rep-rep');
    if(repSel2 && !repSel2._presetReapplyBound){
      repSel2.addEventListener('change', () => {
        const activeBtn = document.querySelector('#rep-presets button.active-preset');
        if(activeBtn) reports.setRange(activeBtn.dataset.preset);
      });
      repSel2._presetReapplyBound = true;
    }
    const repSel = document.getElementById('rep-rep');
    repSel.innerHTML = '<option value="">All reps</option>' + cache.reps.filter(r=>r.rep_id).map(r=>`<option value="${esc(r.rep_id)}">${esc(r.name||r.email)} (${esc(r.rep_id)})</option>`).join('');
    if(!auth.isAdmin()){ repSel.value = auth.repId() || ''; repSel.disabled = true; } else { repSel.disabled = false; }
    const typeSel = document.getElementById('rep-type');
    typeSel.innerHTML = '<option value="">All</option>' + cache.accountTypeList().map(t=>`<option>${esc(t)}</option>`).join('');
    reports.run();
  },
  /* Classify an order by whether the CUSTOMER HAS ACTUALLY PAID.
     - 'paid': money in the door (paid, authorized, fulfilled, etc.)
     - 'void': cancelled/refunded — never was money, or was returned
     - 'pending': invoice sent but customer hasn't paid yet
     Anything null/empty (never pushed to Shopify) is treated as 'pending'
     — safest default; if the merchant collected outside Shopify they can
     switch the filter to "All finalized" to include it. */
  _paidStatuses: new Set(['paid','partially_paid','authorized','partially_fulfilled','fulfilled']),
  _voidStatuses: new Set(['refunded','voided','cancelled']),
  _paymentStatus(o){
    const s = String(o.shopify_status || '').toLowerCase();
    if(reports._paidStatuses.has(s)) return 'paid';
    if(reports._voidStatuses.has(s)) return 'void';
    return 'pending';
  },

  /* Commission rate for an order. An order finalized after this change
     carries the rep's rate AT THAT TIME (payment.commission_pct, stamped
     in orders._finalizeInner), so changing a rep's rate later only affects
     new orders. Older orders have no stamp and fall back to the rep's
     current rate. */
  _commPct(o){
    if(!o) return 0;
    const raw = (o.commission_pct !== undefined && o.commission_pct !== null) ? o.commission_pct
      : (o.payment && o.payment.commission_pct !== undefined && o.payment.commission_pct !== null ? o.payment.commission_pct : null);
    const stamped = raw === null ? NaN : Number(raw);
    return isFinite(stamped) ? stamped : profiles.commissionFor(o.rep_id);
  },
  /* Commission on one order, in whole cents: product revenue (total minus
     shipping and tax) × the order's rate. */
  _comm(o){
    const base = Number(o.total || 0) - Number(o.shipping || 0) - Number(o.tax || 0);
    return round2(base * reports._commPct(o) / 100);
  },
  async filter(){
    const from = document.getElementById('rep-from').value;
    const to   = document.getElementById('rep-to').value;
    const repId= document.getElementById('rep-rep').value;
    const acct = document.getElementById('rep-acct').value.trim().toUpperCase();
    const ord  = document.getElementById('rep-ord').value.trim().toUpperCase();
    const typ  = document.getElementById('rep-type').value;
    const payStatus = document.getElementById('rep-pay-status')?.value || 'paid';
    let q = sb.from('orders').select('*, account:accounts(account_number,business_name,type)').eq('status','finalized').not('is_test','is',true);
    /* Both bounds interpreted in America/Denver (the business timezone) so
       a rep setting "today" gets a full Denver day, not a UTC day that
       includes several extra hours of the next day. */
    if(from) q = q.gte('placed_at', tz.startOfDayUTC(from));
    if(to)   q = q.lte('placed_at', tz.endOfDayUTC(to));
    if(repId) q = q.eq('rep_id', repId);
    if(ord) q = q.ilike('order_number', `%${ord}%`);
    const { data, error } = await q.order('placed_at',{ascending:true});
    if(error){ ui.err(error); return []; }
    const preList = (data||[]).filter(o=>{
      if(acct && !((o.account?.account_number||'').toUpperCase().includes(acct))) return false;
      if(typ && o.account?.type!==typ) return false;
      /* Revenue-producing orders only. Uses PRODUCT revenue (total minus
         shipping and tax) so shipping-only $30 orders and $0 sample-case
         orders both drop out. Rationale: neither has actual product sold,
         neither generates commission, and neither should distort the
         Avg Order, Leaderboard, Revenue trend, or by-rep rollup. The
         orders still show in the Orders list — this only affects
         Reports & KPIs. */
      const productRev = Number(o.total || 0) - Number(o.shipping || 0) - Number(o.tax || 0);
      if(productRev <= 0) return false;
      return true;
    });
    /* Stash the full pre-payment-filter list so the summary can show
       "N invoiced-but-unpaid orders ($X) not counted" alongside the
       paid-only tiles. */
    reports._lastFullList = preList;
    return preList.filter(o => {
      const s = reports._paymentStatus(o);
      if(payStatus === 'paid')    return s === 'paid';
      if(payStatus === 'pending') return s === 'pending';
      return s !== 'void'; /* 'all' — hide cancelled/refunded */
    });
  },
  async run(){
    const list = await reports.filter();
    const rev = list.reduce((s,o)=>s+Number(o.total||0),0);
    const comm = list.reduce((s,o)=>{
      return s + reports._comm(o);
    }, 0);
    document.getElementById('rep-k-orders').textContent = list.length;
    document.getElementById('rep-k-rev').textContent = fmt$(rev);
    document.getElementById('rep-k-avg').textContent = fmt$(list.length?rev/list.length:0);
    document.getElementById('rep-k-comm').textContent = fmt$(comm);

    /* Payment-status transparency note. If the filter is "paid only" (the
       default) and there ARE pending invoices in the same period, show
       exactly how much money is invoiced but not yet collected — so the
       admin knows the paid-only numbers are a subset. */
    const noteEl = document.getElementById('rep-pending-note');
    if(noteEl){
      const payFilter = document.getElementById('rep-pay-status')?.value || 'paid';
      const full = reports._lastFullList || [];
      const pendingList = full.filter(o => reports._paymentStatus(o) === 'pending');
      const pendingRev = pendingList.reduce((s,o)=>s+Number(o.total||0),0);
      if(payFilter === 'paid' && pendingList.length){
        noteEl.classList.remove('hide');
        noteEl.innerHTML = `📋 <b>${pendingList.length} invoice${pendingList.length===1?'':'s'} in this period totaling ${fmt$(pendingRev)}</b> ${pendingList.length===1?'is':'are'} unpaid and NOT counted above (commission excluded). Switch <b>Payment status</b> to "All finalized" or "Invoiced but unpaid" to see them.`;
      } else {
        noteEl.classList.add('hide');
        noteEl.textContent = '';
      }
    }

    const grp = {};
    list.forEach(o=>{
      const t = o.account?.type || 'Unknown';
      grp[t] = grp[t] || {orders:0, units:0, rev:0};
      grp[t].orders++;
      grp[t].units += (o.items||[]).reduce((s,i)=>s+i.qty,0);
      grp[t].rev += Number(o.total||0);
    });
    const rowsT = Object.entries(grp).map(([t,v])=>`<tr><td>${esc(t)}</td><td>${v.orders}</td><td>${v.units}</td><td>${fmt$(v.rev)}</td></tr>`).join('');
    document.getElementById('rep-bytype').innerHTML = rowsT ? `<table><tr><th>Type</th><th>Orders</th><th>Units</th><th>Revenue</th></tr>${rowsT}</table>` : '<div class="muted">No data.</div>';

    /* Pipeline & conversion — admin only */
    await reports.renderPipeline();

    /* Leaderboard — admin only */
    await reports.renderLeaderboard(list);

    /* By rep — admin only */
    const byRepWrap = document.getElementById('rep-byrep-wrap');
    if(auth.isAdmin() && byRepWrap){
      byRepWrap.classList.remove('hide');
      const byRep = {};
      list.forEach(o=>{
        const k = o.rep_id || '(unassigned)';
        byRep[k] = byRep[k] || { orders:0, units:0, rev:0, comm:0 };
        byRep[k].orders++;
        byRep[k].units += (o.items||[]).reduce((s,i)=>s+i.qty,0);
        byRep[k].rev += Number(o.total||0);
        byRep[k].comm += reports._comm(o);
      });
      const byRepRows = Object.entries(byRep)
        .sort((a,b)=>b[1].rev - a[1].rev)
        .map(([repId, v])=>{
          const r = cache.reps.find(x=>x.rep_id===repId);
          const display = r ? `${esc(r.name||r.email)} <span class="muted" style="font-size:11px">(${esc(repId)})</span>` : esc(repId);
          const avg = v.orders ? v.rev/v.orders : 0;
          return `<tr><td>${display}</td><td>${v.orders}</td><td>${v.units}</td><td>${fmt$(v.rev)}</td><td>${fmt$(avg)}</td><td>${fmt$(v.comm)}</td></tr>`;
        }).join('');
      document.getElementById('rep-byrep').innerHTML = byRepRows
        ? `<table><tr><th>Rep</th><th>Orders</th><th>Units</th><th>Revenue</th><th>Avg order</th><th>Commission</th></tr>${byRepRows}</table>`
        : '<div class="muted">No orders in this period.</div>';
    } else if(byRepWrap){
      byRepWrap.classList.add('hide');
    }

    /* trend over time (auto-hidden for short ranges) */
    reports.renderTrend(list);

    /* Year-over-year comparison card */
    await reports.renderYoY(list);

    const rows = list.map(o=>{
      return `<tr>
        <td class="nowrap">${esc(tz.dateOf(o.placed_at))}</td>
        <td>${esc(o.order_number||'')}</td>
        <td>${esc(o.account?.account_number||'')}</td>
        <td>${esc(o.account?.business_name||'')}</td>
        <td>${esc(o.account?.type||'')}</td>
        <td>${esc(o.rep_id||'')}</td>
        <td>${fmt$(o.total)}</td>
      </tr>`;
    }).join('');
    document.getElementById('rep-detail').innerHTML = rows ? `<table><tr><th>Date</th><th>Order</th><th>Account #</th><th>Account</th><th>Type</th><th>Rep</th><th>Total</th></tr>${rows}</table>` : '<div class="muted">No orders match.</div>';
    reports._lastList = list;
  },
  async renderLeaderboard(orderList){
    const wrap = document.getElementById('rep-leaderboard-wrap');
    const tbl  = document.getElementById('rep-leaderboard');
    if(!wrap || !tbl) return;
    if(!auth.isAdmin()){ wrap.classList.add('hide'); return; }
    wrap.classList.remove('hide');

    const fromStr = document.getElementById('rep-from').value;
    const toStr   = document.getElementById('rep-to').value;
    if(!fromStr || !toStr){ tbl.innerHTML='<div class="muted">Pick a range first.</div>'; return; }
    const fromIso = fromStr + 'T00:00:00';
    const toIso   = toStr   + 'T23:59:59';

    /* Aggregate from the already-loaded order list */
    const repStats = {};
    (orderList || []).forEach(o => {
      const k = o.rep_id || '(unassigned)';
      repStats[k] = repStats[k] || { rep_id:k, revenue:0, orders:0, comm:0 };
      const sub = (o.items||[]).reduce((s,i)=>s+i.qty*i.price,0);
      repStats[k].revenue += Number(o.total||0);
      repStats[k].orders++;
      repStats[k].comm += reports._comm(o);
    });

    /* Leads + conversions in same range for close-rate ranking */
    const pq = await sb.from('prospects')
      .select('rep_id, converted_account_id')
      .gte('created_at', fromIso).lte('created_at', toIso);
    (pq.data || []).forEach(p => {
      const k = p.rep_id || '(unassigned)';
      repStats[k] = repStats[k] || { rep_id:k, revenue:0, orders:0, comm:0 };
      repStats[k].leads = (repStats[k].leads||0) + 1;
      if(p.converted_account_id) repStats[k].closed = (repStats[k].closed||0) + 1;
    });

    const reps = Object.values(repStats).map(r => {
      const profile = cache.reps.find(p => p.rep_id === r.rep_id);
      r.name = profile ? (profile.name || profile.email) : r.rep_id;
      r.avgDeal = r.orders ? r.revenue / r.orders : 0;
      r.closeRate = r.leads ? (r.closed||0) / r.leads * 100 : null;
      return r;
    });

    if(!reps.length){ tbl.innerHTML='<div class="muted">No activity in this period.</div>'; return; }

    /* Standard competition ranking (1, 2, 2, 4). Treat missing values as worst rank. */
    const rankBy = (key, descending = true) => {
      const sorted = [...reps].sort((a,b)=>{
        const av = a[key] == null ? -Infinity : a[key];
        const bv = b[key] == null ? -Infinity : b[key];
        return descending ? bv - av : av - bv;
      });
      let lastVal = null, lastRank = 0;
      sorted.forEach((r, idx) => {
        const v = r[key] == null ? -Infinity : r[key];
        const rank = (v === lastVal) ? lastRank : (idx + 1);
        r[`rank_${key}`] = rank;
        lastVal = v; lastRank = rank;
      });
    };
    rankBy('revenue');
    rankBy('orders');
    rankBy('avgDeal');
    rankBy('closeRate');

    const N = reps.length;
    reps.forEach(r => {
      /* If a rep had no leads, give them the worst rank in close rate so it doesn't tank their overall score unfairly — use N */
      const closeRank = r.closeRate == null ? N : r.rank_closeRate;
      r.overall = r.rank_revenue + r.rank_orders + r.rank_avgDeal + closeRank;
    });
    reps.sort((a,b)=> a.overall - b.overall || b.revenue - a.revenue);

    const medal = pos => pos === 1 ? '🥇' : pos === 2 ? '🥈' : pos === 3 ? '🥉' : `#${pos}`;
    const dimRank = r => `<span class="muted" style="font-size:11px">#${r}</span>`;
    const rows = reps.map((r, idx) => `
      <tr>
        <td><b>${medal(idx+1)}</b> ${esc(r.name)} <span class="muted" style="font-size:11px">(${esc(r.rep_id)})</span></td>
        <td>${fmt$(r.revenue)} ${dimRank(r.rank_revenue)}</td>
        <td>${r.orders} ${dimRank(r.rank_orders)}</td>
        <td>${fmt$(r.avgDeal)} ${dimRank(r.rank_avgDeal)}</td>
        <td>${r.closeRate == null ? '—' : (r.closeRate.toFixed(0) + '% ' + dimRank(r.rank_closeRate))}</td>
        <td>${fmt$(r.comm)}</td>
      </tr>
    `).join('');

    tbl.innerHTML = `<table>
      <tr><th>Rep</th><th>Revenue</th><th>Orders</th><th>Avg deal</th><th>Close rate</th><th>Commission</th></tr>
      ${rows}
    </table>`;
  },
  async renderPipeline(){
    const wrap = document.getElementById('rep-pipeline-wrap'); if(!wrap) return;
    if(!auth.isAdmin()){ wrap.classList.add('hide'); return; }
    wrap.classList.remove('hide');

    const fromStr = document.getElementById('rep-from').value;
    const toStr   = document.getElementById('rep-to').value;
    if(!fromStr || !toStr) return;
    const fromIso = fromStr + 'T00:00:00';
    const toIso   = toStr   + 'T23:59:59';
    const dayMs = 86400000;

    /* Leads (prospects) created in window */
    const lq = await sb.from('prospects')
      .select('id, rep_id, created_at, status, converted_account_id')
      .gte('created_at', fromIso).lte('created_at', toIso);
    const leads = lq.error ? [] : (lq.data || []);

    /* Accounts created in window */
    const aq = await sb.from('accounts')
      .select('id, rep_id, created_at')
      .gte('created_at', fromIso).lte('created_at', toIso);
    const accts = aq.error ? [] : (aq.data || []);
    const acctById = {}; accts.forEach(a => acctById[a.id] = a);

    /* For time-to-close, we need converted prospects whose linked account exists.
       Pull all converted prospects (any time) so we can compute close times even
       if the prospect was created before the window. */
    const cq = await sb.from('prospects')
      .select('id, rep_id, created_at, converted_account_id')
      .not('converted_account_id', 'is', null);
    const allConverted = cq.error ? [] : (cq.data || []);

    /* Fetch the linked accounts for those converted prospects to know close date */
    const linkedIds = [...new Set(allConverted.map(p => p.converted_account_id).filter(Boolean))];
    let linkedAccts = {};
    if(linkedIds.length){
      const la = await sb.from('accounts').select('id, created_at').in('id', linkedIds);
      (la.data || []).forEach(a => linkedAccts[a.id] = a);
    }

    /* Closed-in-window = converted prospects where the linked account was created in window */
    const closedInWindow = allConverted.filter(p => {
      const a = linkedAccts[p.converted_account_id];
      return a && a.created_at >= fromIso && a.created_at <= toIso;
    });

    /* Conversion rate scoping: of leads CREATED in window, how many ever converted? */
    const leadsCreatedConverted = leads.filter(l => l.converted_account_id);
    const conversionRate = leads.length ? (leadsCreatedConverted.length / leads.length * 100) : 0;

    /* Avg time-to-close: across all closed-in-window deals */
    let ttcDays = null;
    if(closedInWindow.length){
      const total = closedInWindow.reduce((s,p) => {
        const start = new Date(p.created_at).getTime();
        const end = new Date(linkedAccts[p.converted_account_id].created_at).getTime();
        return s + Math.max(0, (end - start) / dayMs);
      }, 0);
      ttcDays = total / closedInWindow.length;
    }

    document.getElementById('pl-leads').textContent = leads.length;
    document.getElementById('pl-accts').textContent = accts.length;
    document.getElementById('pl-rate').textContent = leads.length ? conversionRate.toFixed(1)+'%' : '—';
    document.getElementById('pl-ttc').textContent = ttcDays === null ? '—' : ttcDays.toFixed(1)+' days';

    /* By-rep breakdown */
    const byRep = {};
    leads.forEach(l => {
      const k = l.rep_id || '(unassigned)';
      byRep[k] = byRep[k] || { leads:0, closed:0, totalDays:0, closedCount:0 };
      byRep[k].leads++;
      if(l.converted_account_id) byRep[k].closed++;
    });
    closedInWindow.forEach(p => {
      const k = p.rep_id || '(unassigned)';
      byRep[k] = byRep[k] || { leads:0, closed:0, totalDays:0, closedCount:0 };
      const a = linkedAccts[p.converted_account_id];
      const days = Math.max(0, (new Date(a.created_at) - new Date(p.created_at)) / dayMs);
      byRep[k].totalDays += days;
      byRep[k].closedCount++;
    });
    const rows = Object.entries(byRep).sort((a,b)=>b[1].closed-a[1].closed).map(([repId, v]) => {
      const r = cache.reps.find(x => x.rep_id === repId);
      const name = r ? `${esc(r.name||r.email)} <span class="muted" style="font-size:11px">(${esc(repId)})</span>` : esc(repId);
      const rate = v.leads ? (v.closed/v.leads*100).toFixed(1)+'%' : '—';
      const avgTtc = v.closedCount ? (v.totalDays/v.closedCount).toFixed(1)+'d' : '—';
      return `<tr><td>${name}</td><td>${v.leads}</td><td>${v.closed}</td><td>${rate}</td><td>${avgTtc}</td></tr>`;
    }).join('');
    document.getElementById('pl-byrep').innerHTML = rows
      ? `<table><tr><th>Rep</th><th>Leads created</th><th>Closed</th><th>Conv. %</th><th>Avg time to close</th></tr>${rows}</table>`
      : '<div class="muted">No prospect activity in this range.</div>';
  },
  async renderYoY(currentList){
    const card = document.getElementById('rep-yoy-card');
    if(!card) return;
    if(reports._mode !== 'yoy'){ card.classList.add('hide'); return; }

    const fromStr = document.getElementById('rep-from').value;
    const toStr   = document.getElementById('rep-to').value;
    const from = new Date(fromStr); const to = new Date(toStr);
    /* Same range, one year earlier */
    const pf = new Date(from); pf.setFullYear(pf.getFullYear()-1);
    const pt = new Date(to);   pt.setFullYear(pt.getFullYear()-1);
    const pfIso = pf.toISOString().slice(0,10);
    const ptIso = pt.toISOString().slice(0,10);

    /* Fetch prior-year same-period orders */
    const repId = document.getElementById('rep-rep').value;
    /* Prior year uses the SAME rules as the current-period list (see
       filter()): Denver day bounds, account # / type filters, product
       revenue > 0, and the selected payment status — so the two columns
       compare like with like. */
    const yAcct = document.getElementById('rep-acct').value.trim().toUpperCase();
    const yType = document.getElementById('rep-type').value;
    const yPay = document.getElementById('rep-pay-status')?.value || 'paid';
    let q = sb.from('orders').select('rep_id, total, shipping, tax, shopify_status, commission_pct:payment->commission_pct, account:accounts(account_number,type)').eq('status','finalized').not('is_test','is',true)
      .gte('placed_at', tz.startOfDayUTC(pfIso)).lte('placed_at', tz.endOfDayUTC(ptIso));
    if(repId) q = q.eq('rep_id', repId);
    const r = await q;
    if(r.error){ card.classList.add('hide'); return; }
    const priorRows = (r.data || []).filter(o => {
      if(yAcct && !((o.account?.account_number || '').toUpperCase().includes(yAcct))) return false;
      if(yType && o.account?.type !== yType) return false;
      if(Number(o.total || 0) - Number(o.shipping || 0) - Number(o.tax || 0) <= 0) return false;
      const s = reports._paymentStatus(o);
      if(yPay === 'paid') return s === 'paid';
      if(yPay === 'pending') return s === 'pending';
      return s !== 'void';
    });
    const priorRev = priorRows.reduce((s,o)=>s+Number(o.total||0),0);
    const priorOrders = priorRows.length;
    const priorComm = priorRows.reduce((s,o)=>{
      return s + reports._comm(o);
    }, 0);

    const curRev = currentList.reduce((s,o)=>s+Number(o.total||0),0);
    const curOrders = currentList.length;
    const curComm = currentList.reduce((s,o)=>{
      return s + reports._comm(o);
    }, 0);

    const pct = (now, then) => {
      if(!then) return now ? '+∞%' : '0.0%';
      const v = ((now-then)/then) * 100;
      return (v >= 0 ? '+' : '') + v.toFixed(1) + '%';
    };
    const ratio = (now, then) => then ? (now/then).toFixed(2) : '—';
    const klass = v => v.startsWith('-') ? 'err' : (v === '0.0%' ? '' : 'ok');

    card.classList.remove('hide');
    const yrThis = from.getFullYear();
    const yrPrev = pf.getFullYear();
    document.getElementById('rep-yoy-body').innerHTML = `
      <div class="muted" style="font-size:12px;margin-bottom:8px">
        Comparing <b>${fromStr} → ${toStr}</b> (${yrThis}) vs <b>${pfIso} → ${ptIso}</b> (${yrPrev})
      </div>
      <div class="table-wrap"><table>
        <tr><th>Metric</th><th>${yrPrev}</th><th>${yrThis}</th><th>Change</th><th>Ratio</th></tr>
        <tr><td>Revenue</td><td>${fmt$(priorRev)}</td><td>${fmt$(curRev)}</td><td><span class="badge ${klass(pct(curRev,priorRev))}">${pct(curRev,priorRev)}</span></td><td>${ratio(curRev,priorRev)}x</td></tr>
        <tr><td>Orders</td><td>${priorOrders}</td><td>${curOrders}</td><td><span class="badge ${klass(pct(curOrders,priorOrders))}">${pct(curOrders,priorOrders)}</span></td><td>${ratio(curOrders,priorOrders)}x</td></tr>
        <tr><td>Commission</td><td>${fmt$(priorComm)}</td><td>${fmt$(curComm)}</td><td><span class="badge ${klass(pct(curComm,priorComm))}">${pct(curComm,priorComm)}</span></td><td>${ratio(curComm,priorComm)}x</td></tr>
      </table></div>
      ${priorOrders === 0 ? '<div class="muted" style="font-size:12px;margin-top:8px">No orders in the prior-year period — ratios shown as ∞.</div>' : ''}
    `;
  },
  renderTrend(list){
    const fromStr = document.getElementById('rep-from').value;
    const toStr   = document.getElementById('rep-to').value;
    const titleEl = document.getElementById('rep-trend-title');
    const wrap    = document.getElementById('rep-trend');
    const trendWrap = document.getElementById('rep-trend-wrap');
    if(!fromStr || !toStr){ trendWrap.classList.add('hide'); return; }
    const from = new Date(fromStr + 'T00:00:00');
    const to   = new Date(toStr   + 'T23:59:59');
    const dayMs = 86400000;
    const days = Math.max(1, Math.ceil((to - from) / dayMs) + 1);
    /* Hide trend for short ranges — summary tiles already show the total */
    if(days <= 31){ trendWrap.classList.add('hide'); return; }
    trendWrap.classList.remove('hide');
    const bucketBy = days <= 120 ? 'week' : 'month';
    titleEl.textContent = 'Revenue trend — by ' + bucketBy;

    const buckets = new Map();
    const keyFor = d => {
      if(bucketBy === 'day'){
        return { key: d.toISOString().slice(0,10), label: d.toLocaleDateString(undefined,{month:'short', day:'numeric'}) };
      }
      if(bucketBy === 'week'){
        const dow = d.getDay() || 7;
        const mon = new Date(d); mon.setDate(d.getDate() - (dow-1)); mon.setHours(0,0,0,0);
        return { key: mon.toISOString().slice(0,10), label: 'Wk of ' + mon.toLocaleDateString(undefined,{month:'short', day:'numeric'}) };
      }
      const m = new Date(d.getFullYear(), d.getMonth(), 1);
      return { key: m.toISOString().slice(0,10), label: m.toLocaleDateString(undefined,{month:'short', year:'numeric'}) };
    };

    const stepper = new Date(from);
    if(bucketBy === 'day'){
      while(stepper <= to){
        const k = keyFor(new Date(stepper));
        buckets.set(k.key, { label:k.label, orders:0, revenue:0 });
        stepper.setDate(stepper.getDate()+1);
      }
    } else if(bucketBy === 'week'){
      const dow = stepper.getDay() || 7;
      stepper.setDate(stepper.getDate() - (dow-1));
      while(stepper <= to){
        const k = keyFor(new Date(stepper));
        buckets.set(k.key, { label:k.label, orders:0, revenue:0 });
        stepper.setDate(stepper.getDate()+7);
      }
    } else {
      stepper.setDate(1);
      while(stepper <= to){
        const k = keyFor(new Date(stepper));
        buckets.set(k.key, { label:k.label, orders:0, revenue:0 });
        stepper.setMonth(stepper.getMonth()+1);
      }
    }

    list.forEach(o=>{
      const k = keyFor(new Date(o.placed_at));
      const b = buckets.get(k.key) || { label:k.label, orders:0, revenue:0 };
      b.orders++;
      b.revenue += Number(o.total||0);
      buckets.set(k.key, b);
    });

    const arr = Array.from(buckets.entries()).map(([key,v])=>({key, ...v}));
    if(!arr.length){ wrap.innerHTML = '<div class="muted">No data.</div>'; return; }
    const maxRev = Math.max(1, ...arr.map(x=>x.revenue));
    const totalRev = arr.reduce((s,x)=>s+x.revenue,0);

    const rows = arr.map(b=>{
      const pct = (b.revenue / maxRev) * 100;
      return `<tr>
        <td class="nowrap">${esc(b.label)}</td>
        <td>${b.orders}</td>
        <td class="nowrap">${fmt$(b.revenue)}</td>
        <td style="min-width:140px;width:100%">
          <div style="position:relative;background:var(--panel-2);border:1px solid var(--line);border-radius:4px;height:18px">
            <div style="position:absolute;left:0;top:0;height:100%;background:linear-gradient(90deg,var(--brand-2),var(--brand));width:${pct.toFixed(1)}%;border-radius:4px"></div>
          </div>
        </td>
      </tr>`;
    }).join('');
    wrap.innerHTML = `<table><tr><th>Period</th><th>Orders</th><th>Revenue</th><th></th></tr>${rows}<tr><td><b>Total</b></td><td><b>${list.length}</b></td><td colspan="2"><b>${fmt$(totalRev)}</b></td></tr></table>`;
  },
  async exportCsv(){
    if(!auth.isAdmin()){
      /* Log the attempted export even though we block it */
      try{ await sb.rpc('log_export', { p_table_name:'orders_report', p_record_count:0, p_filter_desc:'BLOCKED — rep attempted' }); } catch(_){}
      ui.toast('Exports are limited to admins. All this data is visible on screen for you.');
      return;
    }
    const list = reports._lastList || [];
    const from = document.getElementById('rep-from').value;
    const to = document.getElementById('rep-to').value;
    const rep = document.getElementById('rep-rep').value;
    const filterDesc = `Orders ${from} → ${to}${rep?' · rep '+rep:''}`;
    /* Audit log */
    try{ await sb.rpc('log_export', { p_table_name:'orders_report', p_record_count: list.length, p_filter_desc: filterDesc }); } catch(_){}
    const rows = [
      ...csvWatermark(filterDesc),
      ['Date','Order','AccountNumber','Account','Type','Rep','PaymentStatus','Subtotal','Discount','Shipping','Tax','Total','Commission']
    ];
    list.forEach(o=>{
      const sub = (o.items||[]).reduce((s,i)=>s+i.qty*i.price,0);
      const payStatus = reports._paymentStatus(o);
      /* Commission ONLY on paid orders — pending/void get $0.
         Matches on-screen behavior so the CSV reconciles cleanly. */
      const comm = payStatus === 'paid'
        ? reports._comm(o)
        : 0;
      rows.push([
        tz.dateOf(o.placed_at), o.order_number||'',
        o.account?.account_number||'', o.account?.business_name||'',
        o.account?.type||'', o.rep_id||'',
        payStatus,
        sub.toFixed(2), Number(o.discount).toFixed(2),
        Number(o.shipping).toFixed(2), Number(o.tax).toFixed(2),
        Number(o.total).toFixed(2), comm.toFixed(2)
      ]);
    });
    const csv = rows.map(r=>r.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
    const blob = new Blob([csv],{type:'text/csv'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = `reflectco-report-${todayISO()}.csv`; a.click();
    URL.revokeObjectURL(url);
  },
  monthly(){
    const d = tz.todayDate();
    const first = new Date(d.getFullYear(), d.getMonth()-1, 1);
    const last  = new Date(d.getFullYear(), d.getMonth(), 0);
    document.getElementById('rep-from').value = tz.fmtLocal(first);
    document.getElementById('rep-to').value = tz.fmtLocal(last);
    reports.run();
    ui.toast('Last month loaded — export CSV to send commissions.');
  }
};

/* ---------- CUSTOMER SERVICE (rule-based OR live AI via Edge Function) ---------- */
/* ---------- MARKETING MATERIALS (Supabase Storage) ---------- */
const materials = {
  BUCKET: 'materials',
  /* Shared Supabase 'materials' bucket, but each surface writes/reads
     from DIFFERENT physical folders so rep content and customer content
     stay fully separate:
       - CRM reps upload/read from `materials/<category>/` for every
         category EXCEPT Social Media, which maps to `materials/Social
         Media Rep/` so rep-side graphics never leak into the Media
         Portal (and vice versa — the portal keeps using the plain
         `materials/Social Media/` folder).
       - Media Portal reads Training, Instructions, Social Media, Videos
         from their own folder names — code at media.thereflectco.com
         is untouched by this.
     Social Media is the only split category today. _folder() maps the
     UI category name to its storage folder; add new entries here if a
     future category needs the same rep/customer split. */
  CATEGORIES: ['Product Sheets', 'Sell Sheets', 'Brand Assets', 'Order Forms', 'Social Media', 'Training', 'Other'],
  _FOLDER_OVERRIDES: { 'Social Media': 'Social Media Rep' },
  _folder(category){ return materials._FOLDER_OVERRIDES[category] || category; },
  _category(folder){
    for(const [cat, fld] of Object.entries(materials._FOLDER_OVERRIDES)){
      if(fld === folder) return cat;
    }
    return folder;
  },
  _files: [],

  /* Load all files across every category folder. Signed download URLs are
     generated on click, not up-front, so this stays fast even at 100+ files.
     Parallelizes the 6 category listings so total wait ~= slowest single
     bucket call, not sum-of-6. Cuts first-tap latency from ~2s to ~350ms. */
  async loadAll(){
    const listOne = async (cat) => {
      const folder = materials._folder(cat);
      const { data, error } = await sb.storage.from(materials.BUCKET).list(folder, {
        limit: 500, sortBy: { column: 'name', order: 'asc' }
      });
      if(error) return [];
      return (data||[])
        .filter(f => f.name && f.name !== '.emptyFolderPlaceholder')
        /* category stays as the UI label (what the dropdown shows) so
           cards and filters display the clean name; path reflects the
           real storage folder so signed URLs / move / delete land in
           the right place. */
        .map(f => ({ ...f, category: cat, path: `${folder}/${f.name}` }));
    };
    const results = await Promise.all(materials.CATEGORIES.map(listOne));
    materials._files = results.flat();

    /* Batch-sign every file for thumbnails. The materials bucket is
       private; getPublicUrl would return a dead URL. Signed URLs with
       1-hour TTL cover the typical browse session, and the Preview /
       Download / Copy-link paths all re-sign fresh at click time. */
    if (materials._files.length) {
      try {
        const paths = materials._files.map(f => f.path);
        const { data: signed, error } = await sb.storage
          .from(materials.BUCKET)
          .createSignedUrls(paths, 3600);
        if (!error && Array.isArray(signed)) {
          const byPath = Object.create(null);
          signed.forEach(s => { if (s && s.path) byPath[s.path] = s.signedUrl; });
          materials._files.forEach(f => { f._signedUrl = byPath[f.path] || ''; });
        }
      } catch (e) {
        console.warn('[materials] batch sign failed:', e);
      }
    }
  },

  async render(){
    const wrap = document.getElementById('mat-list'); if(!wrap) return;
    /* Populate the category filter once */
    const catSel = document.getElementById('mat-cat-filter');
    if(catSel && catSel.options.length <= 1){
      catSel.innerHTML = '<option value="">All categories</option>' +
        materials.CATEGORIES.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join('');
    }
    wrap.innerHTML = '<div class="muted">Loading…</div>';
    try { await materials.loadAll(); }
    catch(e){ wrap.innerHTML = `<div class="alert err">Load failed: ${esc(e.message||e)}</div>`; return; }

    const q = normSearch(document.getElementById('mat-search')?.value || '');
    const words = q ? q.split(/\s+/).filter(Boolean) : [];
    const catF = document.getElementById('mat-cat-filter')?.value || '';
    const filtered = materials._files.filter(f => {
      if(catF && f.category !== catF) return false;
      if(!words.length) return true;
      const hay = normSearch(f.name + ' ' + f.category);
      return words.every(w => hay.includes(w));
    });
    if(!filtered.length){
      wrap.innerHTML = `<div class="muted">${materials._files.length===0 ? 'No materials uploaded yet.' : 'No materials match the search / filter.'}</div>`;
      return;
    }
    /* Group by category for display */
    const groups = {};
    filtered.forEach(f => { (groups[f.category] = groups[f.category]||[]).push(f); });

    /* Preserve selection across renders (checkbox state stays sticky). */
    materials._selected = materials._selected || new Set();
    /* Prune any selected paths that no longer exist (e.g. after a delete). */
    const validPaths = new Set(filtered.map(f => f.path));
    [...materials._selected].forEach(p => { if(!validPaths.has(p)) materials._selected.delete(p); });

    const isAdmin = auth.isAdmin();

    /* Selection banner (visible when any checkbox is checked) — appears above
       the category list. Both admin and rep get the bulk email; admin also
       gets the ability to bulk-select from the header 'Select all shown'. */
    const banner = `<div id="mat-select-bar" style="display:${materials._selected.size?'flex':'none'};gap:10px;align-items:center;padding:10px 12px;background:rgba(191,90,42,0.12);border:1px solid var(--brand);border-radius:8px;margin-bottom:12px">
      <b><span id="mat-select-count">${materials._selected.size}</span> selected</b>
      <div class="grow"></div>
      <button class="icon-btn primary" onclick="materials.emailSelected()">📧 Email selected</button>
      <button class="icon-btn ghost" onclick="materials._clearSelection()">Clear</button>
    </div>`;

    /* Card helper — produces the portal-style thumbnail/preview block
       for an asset. Images and videos get a real preview via public
       URL; PDFs get rendered natively by the browser inside an iframe;
       Office files (PPTX/DOC/XLS) get Microsoft's Office Online Viewer
       inside an iframe. Everything else falls back to an emoji icon. */
    const cardFor = (f, cat) => {
      const ext = (f.name.split('.').pop()||'').toLowerCase();
      const isImage = ['png','jpg','jpeg','gif','webp'].includes(ext);
      const isVideo = ['mp4','mov','webm','m4v'].includes(ext);
      const isPdf = ext === 'pdf';
      const isOffice = ['pptx','ppt','docx','doc','xlsx','xls'].includes(ext);
      const icon = ({pdf:'📄',png:'🖼',jpg:'🖼',jpeg:'🖼',gif:'🖼',mp4:'🎬',mov:'🎬',doc:'📃',docx:'📃',xls:'📊',xlsx:'📊',ppt:'📽',pptx:'📽',zip:'🗜'}[ext] || '📎');
      const kb = f.metadata?.size ? (f.metadata.size < 1024*1024 ? (f.metadata.size/1024).toFixed(0)+' KB' : (f.metadata.size/1024/1024).toFixed(1)+' MB') : '';
      const when = f.created_at ? new Date(f.created_at).toLocaleDateString() : '';
      const p = esc(f.path).replace(/'/g,'&#39;');
      const nameNormal = f.name.toLowerCase().replace(/[_\-.]/g, ' ');
      const isRepOnly = (/\btraining\b/.test(nameNormal) && /\brep/.test(nameNormal))
                     || /\b12\b.*\breason/.test(nameNormal);
      const repHidden = !isAdmin && isRepOnly;
      const isChecked = materials._selected.has(f.path);

      /* Thumbnail URL — populated by loadAll() via batch
         createSignedUrls (bucket is private, no permanent URL exists).
         A missing _signedUrl falls back to the file-type icon so the
         card still renders. */
      const thumbUrl = f._signedUrl || '';
      let thumb;
      if (isImage) {
        thumb = thumbUrl ? `<img src="${esc(thumbUrl)}" alt="${esc(f.name)}" loading="lazy" style="width:100%;height:100%;object-fit:cover;display:block"/>` : `<div class="mp-asset-icon">${icon}</div>`;
      } else if (isVideo) {
        thumb = thumbUrl ? `<video src="${esc(thumbUrl)}#t=0.5" muted preload="metadata" style="width:100%;height:100%;object-fit:cover;display:block"></video><div class="mp-asset-play">▶</div>` : `<div class="mp-asset-icon">${icon}</div>`;
      } else if (isPdf) {
        /* Browser-native PDF rendering. #toolbar=0&navpanes=0 hides Chrome's
           PDF chrome; #page=1 locks to the first page for the thumbnail. */
        thumb = thumbUrl ? `<iframe src="${esc(thumbUrl)}#toolbar=0&navpanes=0&page=1&view=FitH" style="width:100%;height:100%;border:0;pointer-events:none" loading="lazy" title="${esc(f.name)}"></iframe>` : `<div class="mp-asset-icon">${icon}</div>`;
      } else if (isOffice) {
        /* Office thumbnails intentionally render as a plain icon — the
           Microsoft Office Online Viewer we used to embed here loaded
           its own Save button inside the iframe, which fires a
           oauth.officeapps.live.com OAuth popup when clicked (Microsoft
           wants a OneDrive sign-in to save). Even pointer-events:none
           didn't fully block it in Safari and DuckDuckGo. Preview and
           Download still work via the card buttons; the icon just
           tells the rep what kind of file it is. */
        thumb = `<div class="mp-asset-icon">${icon}</div>`;
      } else {
        thumb = `<div class="mp-asset-icon">${icon}</div>`;
      }

      const checkbox = repHidden ? '' : `<label class="mp-asset-check">
        <input type="checkbox" ${isChecked?'checked':''} data-mat-path="${p}" onchange="materials._toggleSelection('${p}', this.checked)"/>
      </label>`;

      const bulkActions = repHidden ? '' : `
        <button class="mp-icon-btn" onclick="materials.copyLink('${p}')" title="Copy 7-day link">🔗</button>
        <button class="mp-icon-btn" onclick="materials.email('${p}')" title="Email this file">📧</button>`;
      const adminActions = !isAdmin ? '' : `
        <select class="mp-icon-btn" onchange="materials.recategorize('${p}', this.value); this.value='__edit'" title="Move to another category">
          <option value="__edit">✏️</option>
          ${materials.CATEGORIES.map(c => `<option value="${esc(c)}" ${c===cat?'disabled':''}>${esc(c)}${c===cat?' (current)':''}</option>`).join('')}
        </select>
        <button class="mp-icon-btn mp-danger" onclick="materials.remove('${p}')" title="Delete">🗑</button>`;

      return `<div class="mp-asset-card">
        <div class="mp-asset-thumb">
          ${thumb}
          ${checkbox}
        </div>
        <div class="mp-asset-meta">
          <div class="mp-asset-name" title="${esc(f.name)}">${esc(f.name)}${repHidden?' <span class="mp-asset-tag">internal</span>':''}</div>
          <div class="mp-asset-sub">${esc(cat)}${kb?' · '+esc(kb):''}${when?' · '+esc(when):''}</div>
        </div>
        <div class="mp-asset-actions">
          <button class="mp-btn mp-ghost" onclick="materials.view('${p}')">Preview</button>
          <button class="mp-btn mp-primary" onclick="materials.download('${p}')">Download</button>
        </div>
        ${(bulkActions || adminActions) ? `<div class="mp-asset-extra">${bulkActions}${adminActions}</div>` : ''}
      </div>`;
    };

    wrap.innerHTML = `<div class="mp-materials">
      ${banner}
      ${Object.keys(groups).sort().map(cat => `
        <h2 class="mp-category-h">${esc(cat)}</h2>
        <div class="mp-asset-grid">${groups[cat].map(f => cardFor(f, cat)).join('')}</div>
      `).join('')}
    </div>`;
  },

  _toggleSelection(path, checked){
    materials._selected = materials._selected || new Set();
    if(checked) materials._selected.add(path);
    else materials._selected.delete(path);
    const bar = document.getElementById('mat-select-bar');
    const cnt = document.getElementById('mat-select-count');
    if(cnt) cnt.textContent = materials._selected.size;
    if(bar) bar.style.display = materials._selected.size ? 'flex' : 'none';
  },

  _clearSelection(){
    materials._selected = new Set();
    document.querySelectorAll('input[data-mat-path]').forEach(el => el.checked = false);
    const bar = document.getElementById('mat-select-bar');
    if(bar) bar.style.display = 'none';
  },

  async emailSelected(){
    const sel = [...(materials._selected || [])];
    if(!sel.length){ ui.toast('Nothing selected.'); return; }
    ui.busy(true);
    const links = [];
    try {
      for(const path of sel){
        const name = path.split('/').pop();
        const cat = path.split('/').slice(0, -1).join('/');
        const url = await materials._shorten(path, name);
        if(url) links.push({ cat, name, url });
      }
    } catch(e){ ui.busy(false); ui.err(e); return; }
    ui.busy(false);
    if(!links.length){ ui.toast('Could not build download links.'); return; }

    const repName = cache.me?.name || 'The Reflect Co Team';
    const subject = links.length === 1
      ? `The Reflect Co: ${links[0].name.replace(/\.[^.]+$/, '').replace(/[_\-]+/g, ' ')}`
      : `The Reflect Co: ${links.length} materials`;
    const grouped = {};
    links.forEach(l => { (grouped[l.cat] ||= []).push(l); });
    /* Body: one-line intro from the rep, then a per-category list. Each
       item is Name + Download URL on separate lines so the download URL
       becomes a clickable "auto-link" in every mail app. No trailing
       signature — the mail app already stamps the sender identity, and
       the intro line names the rep. */
    let body = `Hi,\n\n${repName} sent you ${links.length} asset${links.length===1?'':'s'} from The Reflect Co.\n\n`;
    body += `HOW TO DOWNLOAD: click any link below, or right-click → Save As. Every link is a direct file and works for 7 days.\n\n`;
    for(const cat of Object.keys(grouped)){
      body += `━━━ ${cat.toUpperCase()} ━━━\n`;
      for(const l of grouped[cat]){
        const clean = l.name.replace(/\.[^.]+$/, '').replace(/[_\-]+/g, ' ');
        body += `${clean}\n${l.url}\n\n`;
      }
    }
    body += `Questions? Reply to this email.\n`;

    ui.modal(`
      <h3>📧 Share ${links.length} selected material${links.length===1?'':'s'}</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">
        Ready-to-share message with download links to all ${links.length}
        selected item${links.length===1?'':'s'} across ${Object.keys(grouped).length}
        categor${Object.keys(grouped).length===1?'y':'ies'}. Links valid for 7 days.
        Copy the message body, or hit "Open in mail app" to draft it — you type
        the recipient in your mail app.
      </p>
      <div class="grid-2">
        <div style="grid-column:1/-1">
          <label>Subject</label>
          <input id="mat-email-subject" value="${esc(subject)}"/>
        </div>
        <div style="grid-column:1/-1">
          <label>Message</label>
          <textarea id="mat-email-body" rows="12" style="font-family:inherit" autofocus>${esc(body)}</textarea>
        </div>
      </div>
      <div id="mat-email-err" class="alert err hide" style="margin-top:10px"></div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="materials._copyEmailBody()">📋 Copy message</button>
        <button class="icon-btn" onclick="materials._sendEmail()">Open in mail app</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
  },

  openUpload(){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    ui.modal(`
      <h3>Upload marketing material</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">PDFs, images, videos, docs. Max 50 MB per file.</p>
      <div class="grid-2">
        <div style="grid-column:1/-1">
          <label>File <span style="color:var(--brand)">*</span></label>
          <input id="mat-file" type="file" accept=".pdf,.png,.jpg,.jpeg,.gif,.mp4,.mov,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip"/>
        </div>
        <div>
          <label>Category <span style="color:var(--brand)">*</span></label>
          <select id="mat-cat">
            ${materials.CATEGORIES.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label>Rename to (optional)</label>
          <input id="mat-name" placeholder="Leave blank to keep original filename"/>
        </div>
      </div>
      <div id="mat-err" class="alert err hide" style="margin-top:10px"></div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="materials.submitUpload()">Upload</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
  },

  async submitUpload(){
    const errEl = document.getElementById('mat-err');
    const show = m => { errEl.textContent = m; errEl.classList.remove('hide'); };
    const fileInput = document.getElementById('mat-file');
    const file = fileInput?.files?.[0];
    if(!file){ show('Pick a file first.'); return; }
    if(file.size > 50 * 1024 * 1024){ show('File is larger than 50 MB. Compress it or split it.'); return; }
    const cat = document.getElementById('mat-cat').value;
    const renameTo = (document.getElementById('mat-name').value||'').trim();
    /* Sanitize filename — strip risky chars, keep the extension */
    const rawName = renameTo || file.name;
    const safeName = rawName.replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '_');
    /* Use the mapped folder name so Social Media uploads land in the
       rep-only "Social Media Rep" folder, not the customer-shared one. */
    const path = `${materials._folder(cat)}/${safeName}`;

    ui.busy(true);
    const { error } = await sb.storage.from(materials.BUCKET).upload(path, file, {
      cacheControl: '3600',
      upsert: true,
      contentType: file.type || 'application/octet-stream'
    });
    ui.busy(false);
    if(error){ show('Upload failed: '+error.message); return; }
    ui.closeModal();
    ui.toast('Uploaded');
    materials.render();
  },

  /* View — opens the file in a new tab so browsers render PDFs, images,
     and videos inline. What every rep uses to actually read/show a doc. */
  async view(path){
    const { data, error } = await sb.storage.from(materials.BUCKET).createSignedUrl(path, 300);
    if(error){ ui.err(error); return; }
    /* Try to open in a new tab. If popup blocker interferes, show a modal
       with a click-through link so we NEVER navigate the current tab away —
       protecting any in-progress order form the rep may have open. */
    const w = window.open(data.signedUrl, '_blank', 'noopener,noreferrer');
    if(!w){
      ui.modal(`
        <h3>Popup was blocked</h3>
        <p style="margin:0 0 12px">Your browser blocked the new-tab popup for this material. Click the link below to open it — it opens in a new tab so any work you have in progress stays intact.</p>
        <p style="margin:0 0 12px"><a href="${esc(data.signedUrl)}" target="_blank" rel="noopener noreferrer" class="icon-btn primary" style="display:inline-block;text-decoration:none">Open material in new tab</a></p>
        <div class="muted" style="font-size:12px;margin-bottom:12px">Tip: allow popups for this site in your browser settings so future clicks open directly.</div>
        <div class="row"><button class="icon-btn ghost" onclick="ui.closeModal()">Close</button></div>
      `);
    }
  },

  /* Download — forces the browser to save the file locally rather than
     open inline. Available to reps (so they can save a PDF to send a
     customer). Uses the ?download query param that Supabase Storage
     honors to set Content-Disposition: attachment. */
  async download(path){
    const filename = path.split('/').pop() || 'file';
    const { data, error } = await sb.storage.from(materials.BUCKET).createSignedUrl(path, 300, { download: filename });
    if(error){ ui.err(error); return; }
    const a = document.createElement('a');
    a.href = data.signedUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  },

  /* Base URL for short links — the /l/ static page on the CRM's own
     GitHub Pages domain. */
  _shortLinkUrl(code){
    return `${window.location.origin}${window.location.pathname.replace(/\/[^/]*$/, '')}/l/#${code}`;
  },

  /* Ask Supabase for a short code for this asset (idempotent — same
     user + same path returns the existing code, no duplicate rows) and
     return the full short URL. Falls back to a raw signed URL if the
     short-link migration hasn't been applied yet. */
  async _shorten(path, filename){
    try {
      const r = await sb.rpc('create_short_link', {
        p_bucket: materials.BUCKET,
        p_path: path,
        p_download_filename: filename || null,
      });
      if(r.error) throw r.error;
      return materials._shortLinkUrl(r.data);
    } catch(_){
      /* Fallback — server-side migration not applied yet. Use the long
         signed URL so the feature still works. */
      const s = await sb.storage.from(materials.BUCKET).createSignedUrl(path, 7 * 24 * 60 * 60);
      return s.data?.signedUrl || '';
    }
  },

  /* Generate a shareable download link for a single asset and copy it
     to clipboard. Paste it into email, SMS, social — anywhere. Uses the
     short-link system when available; falls back to a long signed URL. */
  async copyLink(path){
    const filename = path.split('/').pop() || '';
    const url = await materials._shorten(path, filename);
    if(!url){ ui.toast('Could not generate link.'); return; }
    try {
      await navigator.clipboard.writeText(url);
      ui.toast('🔗 Link copied.');
    } catch(_){
      const t = document.createElement('textarea');
      t.value = url;
      document.body.appendChild(t); t.select();
      document.execCommand('copy');
      t.remove();
      ui.toast('🔗 Link copied.');
    }
  },

  async remove(path){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    if(!confirm(`Delete "${path.split('/').pop()}"? Reps will no longer be able to download it.`)) return;
    const { error } = await sb.storage.from(materials.BUCKET).remove([path]);
    if(error){ ui.err(error); return; }
    ui.toast('Deleted');
    materials.render();
  },

  /* Email — opens the user's default mail app pre-filled with the material's
     signed download link, sender info (rep's profile email), and a template
     body. Recipient enters the To address. Works with any mail client the
     user has set as default (Mac Mail, Outlook, Gmail-as-default, etc). */
  async email(path){
    const filename = path.split('/').pop() || 'file';
    const cat = path.split('/').slice(0, -1).join('/') || '';
    const shareUrl = await materials._shorten(path, filename);
    if(!shareUrl){ ui.toast('Could not generate link.'); return; }
    const repName = cache.me?.name || 'The Reflect Co Team';
    const cleanName = filename.replace(/\.[^.]+$/, '').replace(/[_\-]+/g, ' ');
    const subject = `The Reflect Co: ${cleanName}`;
    const body =
      `Hi,\n\n${repName} sent you an asset from The Reflect Co.\n\n` +
      `HOW TO DOWNLOAD: click the link below, or right-click → Save As. The link is a direct file and works for 7 days.\n\n` +
      `${cleanName}\n${shareUrl}\n\n` +
      `Questions? Reply to this email.\n`;
    ui.modal(`
      <h3>📧 Email material</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">
        Opens your default mail app pre-filled with a download link to
        <b>${esc(filename)}</b>. Link is valid for 7 days.
      </p>
      <div class="grid-2">
        <div style="grid-column:1/-1">
          <label>Subject</label>
          <input id="mat-email-subject" value="${esc(subject)}"/>
        </div>
        <div style="grid-column:1/-1">
          <label>Message</label>
          <textarea id="mat-email-body" rows="7" style="font-family:inherit" autofocus>${esc(body)}</textarea>
        </div>
      </div>
      <div id="mat-email-err" class="alert err hide" style="margin-top:10px"></div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="materials._copyEmailBody()">📋 Copy message</button>
        <button class="icon-btn" onclick="materials._sendEmail()">Open in mail app</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
  },

  async _sendEmail(){
    /* No recipient here — the mail app is where you pick who this goes to.
       The CRM's job stops at the message itself. */
    const subject = (document.getElementById('mat-email-subject')?.value || '').trim();
    const body = document.getElementById('mat-email-body')?.value || '';
    const url = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    window.location.href = url;
    ui.closeModal();
    ui.toast('Opening mail app… pick the recipient there.');
  },

  async _copyEmailBody(){
    const body = document.getElementById('mat-email-body')?.value || '';
    try {
      await navigator.clipboard.writeText(body);
      ui.toast('Copied to clipboard.');
    } catch (_) {
      const ta = document.getElementById('mat-email-body');
      if(ta){ ta.select(); document.execCommand('copy'); ui.toast('Copied.'); }
    }
  },

  /* Admin bulk email — assembles a message body listing EVERY material
     with its own 7-day signed download link, then opens the user's mail
     app with that body pre-filled. Recipient supplies To. */
  async emailAll(){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    ui.busy(true);
    const links = [];
    try {
      for(const cat of materials.CATEGORIES){
        const folder = materials._folder(cat);
        const { data: files } = await sb.storage.from(materials.BUCKET).list(folder);
        for(const f of (files || [])){
          const path = `${folder}/${f.name}`;
          const url = await materials._shorten(path, f.name);
          if(url) links.push({ cat, name: f.name, url });
        }
      }
    } catch (e) {
      ui.busy(false);
      ui.err(e);
      return;
    }
    ui.busy(false);
    if(!links.length){ ui.toast('No materials to send.'); return; }

    const repName = cache.me?.name || 'The Reflect Co Team';
    const subject = `The Reflect Co: complete materials library`;
    const grouped = {};
    links.forEach(l => { (grouped[l.cat] ||= []).push(l); });
    let body = `Hi,\n\n${repName} sent you the complete Reflect Co materials library.\n\n`;
    body += `HOW TO DOWNLOAD: click any link below, or right-click → Save As. Every link is a direct file and works for 7 days.\n\n`;
    for(const cat of Object.keys(grouped)){
      body += `━━━ ${cat.toUpperCase()} ━━━\n`;
      for(const l of grouped[cat]){
        const clean = l.name.replace(/\.[^.]+$/, '').replace(/[_\-]+/g, ' ');
        body += `${clean}\n${l.url}\n\n`;
      }
    }
    body += `Questions? Reply to this email.\n`;

    ui.modal(`
      <h3>📧 Email all materials</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">
        Opens your default mail app with download links to <b>${links.length}</b>
        material${links.length===1?'':'s'} across ${Object.keys(grouped).length}
        categor${Object.keys(grouped).length===1?'y':'ies'}. Links valid for 7 days.
      </p>
      <div class="grid-2">
        <div style="grid-column:1/-1">
          <label>Subject</label>
          <input id="mat-email-subject" value="${esc(subject)}"/>
        </div>
        <div style="grid-column:1/-1">
          <label>Message</label>
          <textarea id="mat-email-body" rows="12" style="font-family:inherit" autofocus>${esc(body)}</textarea>
        </div>
      </div>
      <div id="mat-email-err" class="alert err hide" style="margin-top:10px"></div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="materials._copyEmailBody()">📋 Copy message</button>
        <button class="icon-btn" onclick="materials._sendEmail()">Open in mail app</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
  },

  /* Recategorize — inline dropdown on each row triggers this. Admin picks
     a new category from the "Edit category" dropdown and it applies
     immediately with a confirm. Uses Supabase Storage move() which is
     atomic on their side (no download/reupload) and preserves metadata. */
  async recategorize(oldPath, newCat){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    if(!newCat || newCat === '__edit') return;  /* placeholder option picked */
    const filename = oldPath.split('/').pop() || '';
    /* oldPath holds the raw storage folder (e.g. "Social Media Rep");
       convert back to the UI category for the confirm message so the
       prompt reads "Social Media" not "Social Media Rep". */
    const oldFolder = oldPath.split('/').slice(0, -1).join('/');
    const oldCat = materials._category(oldFolder);
    if(newCat === oldCat) return;  /* no-op */
    if(!confirm(`Move "${filename}" from ${oldCat} to ${newCat}?`)) return;
    const newPath = `${materials._folder(newCat)}/${filename}`;
    ui.busy(true);
    const { error } = await sb.storage.from(materials.BUCKET).move(oldPath, newPath);
    ui.busy(false);
    if(error){ ui.err({ message: 'Move failed: ' + error.message }); return; }
    ui.toast(`Moved to ${newCat}`);
    materials.render();
  }
};

const cs = {
  _history: [],
  _modeBadge(){
    const mode = window.REFLECT_CONFIG?.AI_MODE || 'off';
    if(mode === 'live') return '<span class="badge ok">AI: live</span>';
    return '<span class="badge">AI: rule-based</span>';
  },
  init(){
    document.getElementById('chat-log').innerHTML='';
    cs._history = [];
    const mode = window.REFLECT_CONFIG?.AI_MODE || 'off';
    const badge = document.getElementById('cs-mode-badge');
    if(badge) badge.innerHTML = cs._modeBadge();
    if(mode === 'live'){
      cs.bot("Hi! Ask me anything about your accounts, orders, forecasts, or performance. I can look up records and reason about them.");
    } else {
      cs.bot("Hi! I'm in rule-based mode. Try \"orders for ACC-0001\", \"promo BOGO48\", or \"tax for license\". Real AI mode is coded and ready — flip AI_MODE to 'live' in config.js when your Anthropic API key is set up.");
    }
  },
  async send(){
    const inp = document.getElementById('chat-in');
    const text = inp.value.trim(); if(!text) return;
    inp.value=''; cs.user(text);
    const mode = window.REFLECT_CONFIG?.AI_MODE || 'off';
    if(mode === 'live'){
      await cs.sendToAI(text);
    } else {
      cs.bot(await cs.answer(text));
    }
  },
  async sendToAI(text){
    const log = document.getElementById('chat-log');
    /* loading indicator */
    const loading = document.createElement('div');
    loading.className = 'bubble bot';
    loading.textContent = '…thinking';
    log.appendChild(loading); log.scrollTop = log.scrollHeight;
    cs._history.push({ role: 'user', content: text });
    try{
      const session = await sb.auth.getSession();
      const token = session.data.session?.access_token;
      if(!token){ throw new Error('Not signed in'); }
      const url = window.REFLECT_CONFIG.AI_FUNCTION_URL;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/json',
          'apikey': window.REFLECT_CONFIG.SUPABASE_KEY
        },
        body: JSON.stringify({ messages: cs._history })
      });
      const body = await res.json();
      loading.remove();
      if(!res.ok || body.error){
        cs.bot('⚠ ' + (body.error || `HTTP ${res.status}`));
        return;
      }
      cs._history.push({ role: 'assistant', content: body.message });
      cs.bot(body.message);
    } catch(e){
      loading.remove();
      cs.bot('⚠ ' + (e.message || 'Request failed'));
    }
  },
  user(t){ cs.push('user', t) },
  bot(t){ cs.push('bot', t) },
  push(who,t){
    const log = document.getElementById('chat-log');
    const div = document.createElement('div');
    div.className = 'bubble '+who; div.textContent = t;
    log.appendChild(div); log.scrollTop = log.scrollHeight;
  },
  async answer(q){
    const s = q.toLowerCase();
    const accM = q.match(/ACC-\d{4}/i);
    const ordM = q.match(/ORD-\d+/i);
    const codeM = q.match(/[A-Z0-9]{4,}/);
    if(accM){
      const r = await sb.from('accounts').select('*').ilike('account_number', accM[0]).maybeSingle();
      if(!r.data) return 'No account with that number.';
      const last = await orders.lastForAccount(r.data.id);
      return `${r.data.business_name} (${r.data.type}) — rep ${r.data.rep_id}. Last order: ${last?last.order_number+' on '+last.placed_at.slice(0,10):'none yet'}.`;
    }
    if(ordM){
      const r = await sb.from('orders').select('*, account:accounts(business_name)').ilike('order_number', ordM[0]).maybeSingle();
      if(!r.data) return 'No such order.';
      return `${r.data.order_number} for ${r.data.account?.business_name||'—'}: ${fmt$(r.data.total)} (${r.data.status}). Promo: ${r.data.promo_code||'none'}.`;
    }
    if(s.includes('promo') || s.includes('code')){
      if(codeM){
        const p = cache.promotions.find(x=>x.code===codeM[0].toUpperCase());
        if(p) return `${p.code}: ${p.perks} (min ${p.min_qty||0} units, ${p.active?'active':'off'}).`;
      }
      return 'Active codes: ' + cache.promotions.filter(p=>p.active).map(p=>p.code).join(', ');
    }
    if(s.includes('tax')){
      return `Default tax is ${(ref.taxRateDefault()*100).toFixed(2)}% (${ref.taxLabelDefault()}). Accounts with a sales-tax license on file are not charged tax.`;
    }
    if(s.includes('ship')){
      return `Default shipping is ${fmt$(ref.shipDefault())}. Some volume promos (e.g. FREESHIP24) waive it.`;
    }
    if(s.includes('hi')||s.includes('help')){
      return 'I can look up an account # (ACC-0001), an order # (ORD-1001), or a promo code. Ask about tax, shipping, or reorder due.';
    }
    return 'Rule-based for now. Plug Claude API in to handle freeform questions.';
  }
};

/* ---------- PROFILE (my own contact info) ---------- */
const profile = {
  render(){
    const me = cache.me; if(!me) return;
    const set = (id, val) => { const el = document.getElementById(id); if(el) el.value = val ?? ''; };
    set('p-name', me.name);
    set('p-email', me.email);
    set('p-cell', me.cell);
    set('p-company', me.company);
    set('p-tax-id', me.tax_id);
    set('p-street', me.street);
    set('p-city', me.city);
    set('p-state', me.state);
    set('p-zip', me.zip);
    set('p-ro-repid', me.rep_id || '(not assigned)');
    set('p-ro-role', me.role);
    set('p-ro-comm', (me.commission ?? 0) + '%');
    set('p-ro-terr', (me.territory || []).join(', ') || '—');
    /* Onboarding banner: show if first time */
    const banner = document.getElementById('onboard-banner');
    if(banner) banner.classList.toggle('hide', !!me.onboarded);
  },
  async save(){
    const get = i => (document.getElementById(i)?.value || '').trim();
    const name = get('p-name'); const cell = get('p-cell');
    if(!name || !cell){
      ui.toast('Full name and cell phone are required.');
      return;
    }
    /* Email change flow */
    const newEmail = get('p-email').toLowerCase();
    const currentEmail = (cache.me.email || '').toLowerCase();
    let emailChangeNote = '';
    if(newEmail && newEmail !== currentEmail){
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)){
        ui.toast('Please enter a valid email address.'); return;
      }
      if(!confirm(`Change your email from "${currentEmail}" to "${newEmail}"?\n\nSupabase will send confirmation links to BOTH email addresses. The change takes effect only after you click the link in your new inbox. You can keep signing in with your current email until then.`)){
        document.getElementById('p-email').value = currentEmail;
        return;
      }
      const er = await sb.auth.updateUser({ email: newEmail });
      if(er.error){
        /* Revert the input so the user isn't misled into thinking the change stuck. */
        document.getElementById('p-email').value = currentEmail;
        ui.err(er.error);
        return;
      }
      emailChangeNote = ' Verification email sent to ' + newEmail + '.';
    }
    /* Profile fields (everything except email, which is handled via auth) */
    const payload = {
      name, cell,
      company: get('p-company') || null,
      tax_id: get('p-tax-id') || null,
      street: get('p-street') || null,
      city: get('p-city') || null,
      state: get('p-state') || null,
      zip: get('p-zip') || null,
      onboarded: true
    };
    const r = await sb.from('profiles').update(payload).eq('id', cache.me.id).select().single();
    if(r.error){ ui.err(r.error); return; }
    cache.me = r.data;
    document.getElementById('onboard-banner')?.classList.add('hide');
    ui.toast('Profile saved.' + emailChangeNote);
    profile.render();
  }
};

/* ---------- PROSPECTS ---------- */
const prospects = {
  async list(){
    const { data, error } = await sb.from('prospects').select('*').order('created_at',{ascending:false});
    if(error){ ui.err(error); return []; }
    return data || [];
  },
  async create(payload){
    payload.rep_id = payload.rep_id || auth.repId();
    payload.created_by = (await sb.auth.getUser()).data.user.id;
    const { data, error } = await sb.from('prospects').insert(payload).select().single();
    if(error){ ui.err(error); return null; }
    return data;
  },
  /* Convert a prospect to a real account. Creates the account, links it back, marks converted. */
  async convertToAccount(prospectId){
    const pr = await sb.from('prospects').select('*').eq('id', prospectId).single();
    if(pr.error){ ui.err(pr.error); return null; }
    const p = pr.data;
    if(p.status === 'converted'){ ui.toast('Already converted to ' + (p.converted_account_id || 'an account')); return null; }
    /* Same duplicate check the account form uses, before anything is created. */
    const dupes = await accounts._findDuplicateCandidates(null, { name: p.name, email: p.email, city: p.city });
    if(dupes && dupes.length){
      const list = dupes.slice(0, 5).map(d => `  • ${d.account_number || ''} — ${d.business_name || ''}${d.business_city ? ' (' + d.business_city + ')' : ''}`).join('\n');
      if(!confirm(`"${p.name}" looks like an account that already exists:\n\n${list}\n\nOK — convert anyway and create a second account\nCancel — stop, and link to the existing account instead`)) return null;
    }
    if(!confirm(`Convert "${p.name}" to a real account?\n\nThis creates an account with the prospect's info, then links them so reports can measure time-to-close.`)) return null;
    const userId = (await sb.auth.getUser()).data.user.id;
    /* Create the account from prospect fields */
    const acctPayload = {
      business_name: p.name,
      billing_name: p.primary_contact || null,
      email: p.email || null,
      cell: p.phone || null,
      business_address: p.city ? [p.city, p.state].filter(Boolean).join(', ') : null,
      /* Structured city/state too — orders are blocked until these exist. */
      business_city: p.city || null,
      business_state: /^[A-Za-z]{2}$/.test(String(p.state || '').trim()) ? String(p.state).trim().toUpperCase() : null,
      type: p.account_type || 'Other',
      rep_id: p.rep_id || auth.repId(),
      created_by: userId
    };
    const ar = await sb.from('accounts').insert(acctPayload).select().single();
    if(ar.error){ ui.err(ar.error); return null; }
    /* Mark prospect converted with the new account ID. If this second write
       fails (RLS, network), roll back the just-created account so we don't
       leave a duplicate/orphan account with no prospect link. */
    const upd = await sb.from('prospects').update({
      status: 'converted',
      converted_account_id: ar.data.id
    }).eq('id', prospectId).select();
    if(upd.error || !upd.data || upd.data.length === 0){
      try { await sb.from('accounts').delete().eq('id', ar.data.id); } catch(_){}
      ui.err(upd.error || { message: 'Prospect update blocked by RLS. The just-created account has been rolled back — try again or contact your admin.' });
      return null;
    }
    /* Mirror the new account to Shopify the same way a manually created
       account is, so its first order doesn't fail on a missing customer.
       Never for test-mode reps. Failure is logged, not fatal. */
    const inTestMode = !!(cache.me && cache.me.test_mode && cache.me.role !== 'admin');
    if(shopify.mode() === 'live' && !inTestMode){
      try { await shopify.call('push_account', { account_id: ar.data.id }); }
      catch(e){ console.warn('shopify push_account failed after prospect conversion:', e); }
    }
    ui.toast(`Converted to ${ar.data.account_number}`);
    return ar.data;
  }
};

/* ---------- FORECASTS ---------- */
const forecasts = {
  monthStart(d){ const x = d ? new Date(d) : new Date(); return new Date(x.getFullYear(), x.getMonth(), 1).toISOString().slice(0,10); },
  async list(filter){
    let q = sb.from('forecasts').select('*, account:accounts(business_name,account_number,type), prospect:prospects(name,account_type)').order('period_month',{ascending:false}).order('created_at',{ascending:false});
    if(filter?.period) q = q.eq('period_month', filter.period);
    if(filter?.rep_id) q = q.eq('rep_id', filter.rep_id);
    if(filter?.status) q = q.eq('status', filter.status);
    const { data, error } = await q;
    if(error){ ui.err(error); return []; }
    return data || [];
  },
  async render(){
    /* period filter */
    const periodSel = document.getElementById('fc-period');
    const cur = periodSel.value || forecasts.monthStart();
    periodSel.innerHTML = forecasts._periodOptions(cur);
    /* rep filter (admin only) */
    const repSel = document.getElementById('fc-rep');
    repSel.parentElement.style.display = auth.isAdmin() ? '' : 'none';
    if(auth.isAdmin()){
      const curR = repSel.value;
      repSel.innerHTML = '<option value="">All reps</option>' + cache.reps.filter(r=>r.rep_id).map(r=>`<option value="${esc(r.rep_id)}" ${curR===r.rep_id?'selected':''}>${esc(r.name||r.email)} (${esc(r.rep_id)})</option>`).join('');
    }
    const filter = { period: cur };
    if(auth.isAdmin() && repSel.value) filter.rep_id = repSel.value;
    const list = await forecasts.list(filter);

    /* summary tiles — zero-sum: dollar totals are the raw forecast, no
       weighting by close %. Close % is kept per-forecast as an informational
       note only. Cases = totals ÷ case price. */
    const open = list.filter(f=>f.status==='open' || f.status==='pending');
    const totalMonthly = open.reduce((s,f)=>s+Number(f.monthly_amount||0),0);
    const totalQuarterly = open.reduce((s,f)=>s+Number(f.quarterly_amount||0),0);
    const casePrice = Number(cache.settings.forecast_case_price || 552);
    const monthlyCases = casePrice>0 ? Math.ceil(totalMonthly/casePrice) : 0;
    const quarterlyCases = casePrice>0 ? Math.ceil(totalQuarterly/casePrice) : 0;

    document.getElementById('fc-k-monthly').textContent = fmt$(totalMonthly);
    document.getElementById('fc-k-quarterly').textContent = fmt$(totalQuarterly);
    document.getElementById('fc-k-cases').textContent = monthlyCases + ' cases';
    document.getElementById('fc-k-qcases').textContent = quarterlyCases + ' cases';

    /* admin rollup */
    const rollupWrap = document.getElementById('fc-admin-rollup');
    if(auth.isAdmin()){
      rollupWrap.parentElement.classList.remove('hide');
      const byRep = {}; const byType = {};
      open.forEach(f=>{
        const k = f.rep_id || '(unassigned)';
        byRep[k] = byRep[k] || {monthly:0,quarterly:0,count:0};
        byRep[k].monthly += Number(f.monthly_amount||0);
        byRep[k].quarterly += Number(f.quarterly_amount||0);
        byRep[k].count++;
        const t = f.account_type || f.account?.type || f.prospect?.account_type || 'Unknown';
        byType[t] = byType[t] || {monthly:0,quarterly:0,count:0};
        byType[t].monthly += Number(f.monthly_amount||0);
        byType[t].quarterly += Number(f.quarterly_amount||0);
        byType[t].count++;
      });
      const repRows = Object.entries(byRep).sort((a,b)=>b[1].monthly-a[1].monthly).map(([k,v])=>{
        const r = cache.reps.find(x=>x.rep_id===k);
        const cases = casePrice>0 ? Math.ceil(v.monthly/casePrice) : 0;
        return `<tr><td>${esc((r?.name||r?.email||k))}</td><td>${v.count}</td><td>${fmt$(v.monthly)}</td><td>${fmt$(v.quarterly)}</td><td>${cases}</td></tr>`;
      }).join('');
      const typeRows = Object.entries(byType).sort((a,b)=>b[1].monthly-a[1].monthly).map(([k,v])=>{
        const cases = casePrice>0 ? Math.ceil(v.monthly/casePrice) : 0;
        return `<tr><td>${esc(k)}</td><td>${v.count}</td><td>${fmt$(v.monthly)}</td><td>${fmt$(v.quarterly)}</td><td>${cases}</td></tr>`;
      }).join('');
      document.getElementById('fc-admin-rollup').innerHTML = `
        <h3 style="margin-top:0">By rep</h3>
        ${repRows ? `<table><tr><th>Rep</th><th># Forecasts</th><th>Monthly</th><th>Quarterly</th><th>Cases Appose Lip TX</th></tr>${repRows}</table>` : '<div class="muted">No forecasts.</div>'}
        <h3 style="margin-top:14px">By account type</h3>
        ${typeRows ? `<table><tr><th>Type</th><th># Forecasts</th><th>Monthly</th><th>Quarterly</th><th>Cases</th></tr>${typeRows}</table>` : '<div class="muted">No data.</div>'}
      `;
    } else {
      rollupWrap.parentElement.classList.add('hide');
    }

    /* detail list */
    const wrap = document.getElementById('fc-list');
    if(!list.length){ wrap.innerHTML = '<div class="muted">No forecasts for this period yet. Tap "+ New Forecast".</div>'; return; }
    wrap.innerHTML = list.map(f=>{
      const name = f.account?.business_name || f.prospect?.name || '(unlinked)';
      const tag = f.account_id ? `<span class="badge ok">Account</span>` : `<span class="badge warn">Prospect</span>`;
      const stat = {open:'info', pending:'warn', won:'ok', lost:'err'}[f.status] || 'info';
      return `<div class="list-item">
        <div class="grow">
          <div class="title">${esc(name)} ${tag} <span class="badge ${stat}">${esc(f.status)}</span></div>
          <div class="meta">${f.period_month} · ${esc(f.account_type||'')} · ${esc(f.appointment_kind||'')} · monthly ${fmt$(f.monthly_amount)} · quarterly ${fmt$(f.quarterly_amount)} · ${f.close_probability||0}% likely</div>
        </div>
        <button class="icon-btn" onclick="forecasts.open('${f.id}')">Open</button>
      </div>`;
    }).join('');
  },
  _periodOptions(selected){
    const d = new Date(); const out = [];
    for(let i=-2; i<=10; i++){
      const m = new Date(d.getFullYear(), d.getMonth()+i, 1);
      const iso = m.toISOString().slice(0,10);
      const label = m.toLocaleString(undefined,{month:'long', year:'numeric'});
      out.push(`<option value="${iso}" ${selected===iso?'selected':''}>${label}</option>`);
    }
    /* Keep a forecast's own month selectable when it falls outside the
       window above — otherwise the picker silently defaulted to the first
       month listed and saving moved the forecast to a different month. */
    if(selected && !out.some(o => o.includes(`value="${selected}"`))){
      const [sy, sm] = String(selected).split('-').map(Number);
      const sLabel = (sy && sm) ? new Date(sy, sm - 1, 1).toLocaleString(undefined,{month:'long', year:'numeric'}) : String(selected);
      out.unshift(`<option value="${esc(selected)}" selected>${esc(sLabel)}</option>`);
    }
    return out.join('');
  },
  async openNew(){ forecasts.open(null) },

  /* Add a note to the forecast's linked account's call/visit log.
     Writes to account_notes (same table the account edit modal uses),
     so a note added here shows up on the account page too — one source
     of truth. */
  async addAccountNote(accountId){
    if(!accountId) return;
    const inp = document.getElementById('fc-note-text');
    const text = (inp?.value || '').trim();
    if(!text) return;
    const userId = (await sb.auth.getUser()).data.user?.id;
    const r = await sb.from('account_notes').insert({
      account_id: accountId,
      text,
      author_id: userId,
      rep_id: auth.repId() || null
    });
    if(r.error){ ui.err(r.error); return; }
    if(inp) inp.value = '';
    accounts.renderNotes(accountId, 'fc-acc-notes');
    ui.toast('Note saved to account.');
  },
  _casePrice(){ return Number(cache.settings.forecast_case_price || 552); },
  _caseOptions(currentAmount){
    const price = forecasts._casePrice();
    const currentCases = price>0 ? Math.round((Number(currentAmount)||0) / price) : 0;
    const opts = ['<option value="">— pick number of cases —</option>'];
    for(let n = 0; n <= 30; n++){
      const dollars = n * price;
      const sel = n === currentCases ? 'selected' : '';
      opts.push(`<option value="${n}" ${sel}>${n} case${n===1?'':'s'} — ${fmt$(dollars)}</option>`);
    }
    return opts.join('');
  },
  _applyCases(period, n){
    const price = forecasts._casePrice();
    const dollars = Number(n||0) * price;
    const el = document.getElementById(period === 'monthly' ? 'f-monthly' : 'f-quarterly');
    if(el) el.value = dollars.toFixed(2);
  },
  async _hydrateTargets(){
    /* Build searchable index of accounts + prospects for the picker. */
    const [accs, pros] = await Promise.all([accounts.list(), prospects.list()]);
    forecasts._idx = {
      accs: (accs||[]).map(a => ({
        id: a.id,
        display: `📒 ${a.account_number||''} — ${a.business_name || '(unnamed)'}`,
        hay: normSearch([a.account_number, a.business_name, a.billing_name, a.cell, a.business_phone, a.business_city, a.business_street, a.email, a.type].filter(Boolean).join(' ')),
        raw: a
      })),
      pros: (pros||[]).map(p => ({
        id: p.id,
        display: `🌱 ${p.name||'(unnamed)'}`,
        hay: normSearch([p.name, p.primary_contact, p.city, p.state, p.account_type].filter(Boolean).join(' ')),
        raw: p
      }))
    };
  },
  _filterTargets(){
    const q = normSearch((document.getElementById('f-search')?.value || '').trim());
    const picker = document.getElementById('f-target-picker');
    if(!picker) return;
    const idx = forecasts._idx || { accs: [], pros: [] };
    const filt = items => q ? items.filter(x => x.hay.includes(q)) : items;
    const a = filt(idx.accs).slice(0, 40);
    const p = filt(idx.pros).slice(0, 40);
    if(!a.length && !p.length){
      picker.innerHTML = '<div style="padding:10px;color:var(--muted);font-size:13px">No matches. Use “+ Add new prospect” below.</div>';
      picker.classList.remove('hide');
      return;
    }
    const row = (kind, x) => `<div style="padding:8px 10px;cursor:pointer;border-bottom:1px solid var(--line)" onmousedown="forecasts._pickTarget('${kind}','${x.id}')">${esc(x.display)}</div>`;
    picker.innerHTML =
      (a.length ? '<div style="padding:4px 10px;font-size:11px;text-transform:uppercase;color:var(--muted);background:var(--panel-2)">Accounts</div>' + a.map(x => row('acc', x)).join('') : '') +
      (p.length ? '<div style="padding:4px 10px;font-size:11px;text-transform:uppercase;color:var(--muted);background:var(--panel-2)">Prospects</div>' + p.map(x => row('pros', x)).join('') : '');
    picker.classList.remove('hide');
  },
  _closeTargetPicker(){ document.getElementById('f-target-picker')?.classList.add('hide'); },
  _pickTarget(kind, id){
    const idx = forecasts._idx || { accs: [], pros: [] };
    const items = kind === 'acc' ? idx.accs : idx.pros;
    const it = items.find(x => x.id === id);
    if(!it) return;
    document.getElementById('f-search').value = it.display;
    document.getElementById('f-target').value = `${kind}:${id}`;
    forecasts._closeTargetPicker();
    /* Auto-populate primary contact + account type from the picked record.
       Overwrites existing values so the picker actually reflects the account. */
    const contactEl = document.getElementById('f-contact');
    const typeEl    = document.getElementById('f-type');
    if(kind === 'acc'){
      const a = it.raw;
      if(contactEl) contactEl.value = a.billing_name || a.primary_contact || contactEl.value || '';
      if(typeEl && a.type){
        const opt = Array.from(typeEl.options).find(o => o.value === a.type || o.textContent === a.type);
        if(opt) typeEl.value = opt.value;
      }
    } else {
      const p = it.raw;
      if(contactEl) contactEl.value = p.primary_contact || contactEl.value || '';
      if(typeEl && p.account_type){
        const opt = Array.from(typeEl.options).find(o => o.value === p.account_type || o.textContent === p.account_type);
        if(opt) typeEl.value = opt.value;
      }
    }
  },
  async open(id){
    let f = null;
    if(id){
      const r = await sb.from('forecasts').select('*').eq('id', id).single();
      if(r.error){ ui.err(r.error); return; }
      f = r.data;
    }
    const isNew = !f;
    const fc = f || {
      period_month: forecasts.monthStart(),
      rep_id: auth.repId(),
      account_id: null, prospect_id: null,
      primary_contact:'', account_type:'Medical Spa',
      appointment_kind:'existing', appointment_date:null,
      monthly_amount:0, quarterly_amount:0,
      close_probability:50, status:'open',
      source:'', notes:''
    };
    await forecasts._hydrateTargets();
    const typeOpts = cache.accountTypeList().map(t=>`<option ${fc.account_type===t?'selected':''}>${t}</option>`).join('');
    const periodOpts = forecasts._periodOptions(fc.period_month);

    /* Preload search box with existing selection's display string */
    let initialDisplay = '';
    let initialTarget = '';
    if(fc.account_id){
      const a = forecasts._idx.accs.find(x => x.id === fc.account_id);
      if(a){ initialDisplay = a.display; initialTarget = 'acc:'+fc.account_id; }
    } else if(fc.prospect_id){
      const p = forecasts._idx.pros.find(x => x.id === fc.prospect_id);
      if(p){ initialDisplay = p.display; initialTarget = 'pros:'+fc.prospect_id; }
    }

    ui.modal(`
      <h3>${isNew?'New forecast':'Edit forecast'}</h3>
      <div class="grid-2">
        <div><label>Forecast month</label><select id="f-period">${periodOpts}</select></div>
        <div style="position:relative">
          <label>Account or Prospect</label>
          <input id="f-search" placeholder="Search name, contact, city, account #…" autocomplete="off"
                 value="${esc(initialDisplay)}"
                 oninput="forecasts._filterTargets()"
                 onfocus="forecasts._filterTargets()"
                 onblur="setTimeout(()=>forecasts._closeTargetPicker(), 200)"/>
          <input type="hidden" id="f-target" value="${esc(initialTarget)}"/>
          <div id="f-target-picker" class="hide"
               style="position:absolute;top:100%;left:0;right:0;max-height:240px;overflow-y:auto;background:var(--panel);border:1px solid var(--line);border-radius:6px;z-index:100;box-shadow:0 4px 12px rgba(0,0,0,0.2)"></div>
          <div class="row" style="margin-top:6px;gap:6px">
            <button type="button" class="icon-btn ghost" onclick="forecasts.addProspectInline()">+ Add new prospect</button>
            <button type="button" class="icon-btn ghost" onclick="forecasts.convertSelectedProspect()">→ Convert to account</button>
          </div>
        </div>
        <div><label>Primary contact</label><input id="f-contact" value="${esc(fc.primary_contact)}"/></div>
        <div><label>Account type</label><select id="f-type">${typeOpts}</select></div>
        <div><label>Appointment kind</label>
          <select id="f-kind">
            <option value="existing" ${fc.appointment_kind==='existing'?'selected':''}>Existing customer</option>
            <option value="new" ${fc.appointment_kind==='new'?'selected':''}>New (prospect)</option>
          </select>
        </div>
        <div><label>Appointment date</label><input id="f-apptdate" type="date" value="${fc.appointment_date||''}"/></div>
        <div><label>Monthly cases</label>
          <select id="f-mcases" onchange="forecasts._applyCases('monthly', this.value)">${forecasts._caseOptions(fc.monthly_amount)}</select>
        </div>
        <div><label>Monthly forecast ($)</label><input id="f-monthly" type="number" step="0.01" value="${fc.monthly_amount||0}"/></div>
        <div><label>Quarterly cases</label>
          <select id="f-qcases" onchange="forecasts._applyCases('quarterly', this.value)">${forecasts._caseOptions(fc.quarterly_amount)}</select>
        </div>
        <div><label>Quarterly forecast ($)</label><input id="f-quarterly" type="number" step="0.01" value="${fc.quarterly_amount||0}"/></div>
        <div><label>Likely closing (%) <span class="muted" style="font-size:11px">— informational only, doesn't reduce forecast</span></label><input id="f-prob" type="number" min="0" max="100" value="${fc.close_probability||0}"/></div>
        <div><label>Status</label>
          <select id="f-status">
            ${['open','pending','won','lost'].map(s=>`<option ${fc.status===s?'selected':''}>${s}</option>`).join('')}
          </select>
        </div>
        <div><label>Source of business</label><input id="f-source" value="${esc(fc.source||'')}" placeholder="Referral, trade show, cold call…"/></div>
        <div style="grid-column:1/-1"><label>Forecast-only notes <span class="muted" style="font-size:11px">— stays on this forecast</span></label><textarea id="f-notes">${esc(fc.notes||'')}</textarea></div>
      </div>
      ${fc.account_id ? `
      <div style="margin-top:16px;padding:12px;border:1px solid var(--line);border-radius:6px;background:var(--panel-2)">
        <div style="font-weight:600;font-size:13px;margin-bottom:4px">📋 Account call / visit log</div>
        <div class="muted" style="font-size:11px;margin:0 0 10px">Synced with the account's main log — notes you add here show up on the account page, and vice versa.</div>
        <div id="fc-acc-notes"><div class="muted" style="font-size:12px">Loading…</div></div>
        <div class="row" style="gap:8px;margin-top:8px">
          <input id="fc-note-text" placeholder="Add a note (call, visit, update…)" onkeydown="if(event.key==='Enter')forecasts.addAccountNote('${fc.account_id}')"/>
          <button class="icon-btn" onclick="forecasts.addAccountNote('${fc.account_id}')">Add</button>
        </div>
      </div>` : ''}
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="forecasts.save('${fc.id||''}', ${isNew})">Save</button>
        ${!isNew?`<button class="icon-btn danger" onclick="forecasts.remove('${fc.id}')">Delete</button>`:''}
        <button class="icon-btn ghost" onclick="ui.closeModal()">Close</button>
      </div>
    `);
    /* Load the linked account's existing call/visit log into the inline
       section. Skipped for prospect-based forecasts (no account yet). */
    if(fc.account_id){
      accounts.renderNotes(fc.account_id, 'fc-acc-notes');
    }
  },
  async convertSelectedProspect(){
    const tgt = document.getElementById('f-target')?.value || '';
    if(!tgt.startsWith('pros:')){
      ui.toast('Pick a 🌱 Prospect from the search box first to convert.');
      return;
    }
    const prospectId = tgt.slice(5);
    const newAccount = await prospects.convertToAccount(prospectId);
    if(!newAccount) return;
    /* Update the picker index: add the new account, drop the converted prospect. */
    forecasts._idx = forecasts._idx || { accs: [], pros: [] };
    forecasts._idx.accs.push({
      id: newAccount.id,
      display: `📒 ${newAccount.account_number||''} — ${newAccount.business_name||'(unnamed)'}`,
      hay: normSearch([newAccount.account_number, newAccount.business_name, newAccount.billing_name, newAccount.cell, newAccount.business_city, newAccount.email, newAccount.type].filter(Boolean).join(' ')),
      raw: newAccount
    });
    forecasts._idx.pros = forecasts._idx.pros.filter(p => p.id !== prospectId);
    /* Re-point the form target at the new account. */
    forecasts._pickTarget('acc', newAccount.id);
  },
  async addProspectInline(){
    const name = prompt('Prospect (business) name:'); if(!name) return;
    const contact = prompt('Primary contact (optional):') || '';
    const city = prompt('City (optional):') || '';
    const state = prompt('State (optional):') || '';
    const p = await prospects.create({ name, primary_contact:contact, city, state, account_type:document.getElementById('f-type')?.value || null });
    if(!p) return;
    /* Add the new prospect to the picker index and select it. */
    forecasts._idx = forecasts._idx || { accs: [], pros: [] };
    forecasts._idx.pros.push({
      id: p.id,
      display: `🌱 ${p.name}`,
      hay: normSearch([p.name, p.primary_contact, p.city, p.state, p.account_type].filter(Boolean).join(' ')),
      raw: p
    });
    forecasts._pickTarget('pros', p.id);
    ui.toast('Prospect added');
  },
  async save(id, isNew){
    const get = i=>document.getElementById(i).value;
    const target = get('f-target');
    if(!target){ ui.toast('Pick an account or add a prospect.'); return; }
    const [kind, refId] = target.split(':');
    const payload = {
      rep_id: auth.repId(),
      account_id: kind==='acc' ? refId : null,
      prospect_id: kind==='pros' ? refId : null,
      period_month: get('f-period'),
      primary_contact: get('f-contact'),
      account_type: get('f-type'),
      appointment_kind: get('f-kind'),
      appointment_date: get('f-apptdate') || null,
      monthly_amount: parseFloat(get('f-monthly')||'0'),
      quarterly_amount: parseFloat(get('f-quarterly')||'0'),
      close_probability: Math.min(100, Math.max(0, parseInt(get('f-prob')||'0',10))),
      status: get('f-status'),
      source: get('f-source'),
      notes: get('f-notes'),
      updated_at: new Date().toISOString()
    };
    /* Editing keeps the forecast with its original rep — only a NEW
       forecast is stamped with the signed-in user's rep ID. (An admin
       saving a rep's forecast used to move it to the admin.) */
    if(!isNew) delete payload.rep_id;
    let q;
    if(isNew){
      payload.created_by = (await sb.auth.getUser()).data.user.id;
      q = await sb.from('forecasts').insert(payload).select().single();
    } else {
      q = await sb.from('forecasts').update(payload).eq('id', id).select().single();
    }
    if(q.error){ ui.err(q.error); return; }
    ui.closeModal(); ui.toast(isNew?'Forecast added':'Saved'); forecasts.render();
  },
  async remove(id){
    if(!confirm('Delete this forecast?')) return;
    const r = await sb.from('forecasts').delete().eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    if(!r.data || r.data.length === 0){
      alert('Delete did not go through. This forecast may belong to another rep.');
      return;
    }
    ui.closeModal(); ui.toast('Deleted'); forecasts.render();
  },
  async exportCsv(){
    if(!auth.isAdmin()){
      try{ await sb.rpc('log_export', { p_table_name:'forecasts', p_record_count:0, p_filter_desc:'BLOCKED — rep attempted' }); } catch(_){}
      ui.toast('Exports are limited to admins. All this data is visible on screen for you.');
      return;
    }
    /* export current view */
    forecasts.list({period: document.getElementById('fc-period').value}).then(async list=>{
      const period = document.getElementById('fc-period').value;
      const filterDesc = `Forecasts · ${period}`;
      try{ await sb.rpc('log_export', { p_table_name:'forecasts', p_record_count: list.length, p_filter_desc: filterDesc }); } catch(_){}
      const rows = [
        ...csvWatermark(filterDesc),
        ['Period','Rep','Type','Name','Primary contact','Account type','Appt kind','Appt date','Monthly','Quarterly','Close %','Status','Source','Notes']
      ];
      list.forEach(f=>{
        const name = f.account?.business_name || f.prospect?.name || '(unlinked)';
        const type = f.account_id ? 'Account' : 'Prospect';
        rows.push([f.period_month, f.rep_id, type, name, f.primary_contact||'', f.account_type||'', f.appointment_kind||'', f.appointment_date||'', Number(f.monthly_amount||0).toFixed(2), Number(f.quarterly_amount||0).toFixed(2), f.close_probability||0, f.status, f.source||'', (f.notes||'').replace(/\n/g,' ')]);
      });
      const csv = rows.map(r=>r.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
      const blob = new Blob([csv],{type:'text/csv'});
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `forecasts-${todayISO()}.csv`; a.click();
    });
  }
};

/* ---------- REMINDERS ----------
   Per-user pop-up reminders tied to accounts. Toast-style non-blocking
   notifications appear when a reminder is due; user can snooze (default
   1 hour, dropdown for other durations) or dismiss. Polling runs every
   60s once boot() finishes. Visibility is enforced by RLS — a user only
   ever sees their own rows. */
const reminders = {
  _pollTimer: null,
  _shownIds: new Set(),      /* toast is on-screen right now for these ids */

  /* --- reads --- */
  async _fetch(includeDismissed){
    let q = sb.from('reminders')
      .select('id, account_id, title, due_at, snoozed_until, dismissed_at, created_at, account:accounts(business_name)')
      .order('due_at', { ascending: true });
    if(!includeDismissed) q = q.is('dismissed_at', null);
    const { data, error } = await q;
    if(error){ console.warn('reminders fetch failed', error); return []; }
    return data || [];
  },
  _effectiveDue(r){
    /* If snoozed to a future time, that's when it next fires. Otherwise due_at. */
    const s = r.snoozed_until ? new Date(r.snoozed_until).getTime() : 0;
    const d = new Date(r.due_at).getTime();
    return Math.max(s, d);
  },
  _isDueNow(r){
    if(r.dismissed_at) return false;
    return reminders._effectiveDue(r) <= Date.now();
  },

  /* --- writes --- */
  async create({account_id, title, due_at}){
    const me = (await sb.auth.getUser()).data.user;
    const payload = {
      account_id, title, due_at,
      created_by: me.id,
      rep_id: auth.repId() || null
    };
    const r = await sb.from('reminders').insert(payload).select().single();
    if(r.error){ ui.err(r.error); return null; }
    ui.toast('Reminder set');
    reminders._updateBadge();
    return r.data;
  },
  async snooze(id, minutes){
    const until = new Date(Date.now() + minutes*60*1000).toISOString();
    const r = await sb.from('reminders').update({ snoozed_until: until }).eq('id', id).select().single();
    if(r.error){ ui.err(r.error); return; }
    reminders._closeToast(id);
    ui.toast(`Snoozed ${reminders._fmtDuration(minutes)}`);
  },
  async dismiss(id){
    const r = await sb.from('reminders').update({ dismissed_at: new Date().toISOString() }).eq('id', id).select().single();
    if(r.error){ ui.err(r.error); return; }
    reminders._closeToast(id);
    ui.toast('Dismissed');
  },
  async remove(id, accountId){
    if(!confirm('Delete this reminder?')) return;
    const r = await sb.from('reminders').delete().eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    if(accountId) reminders.renderAccountSection(accountId);
    if(!document.getElementById('view-reminders').classList.contains('hide')) reminders.render();
    reminders._updateBadge();
  },

  /* --- formatting helpers --- */
  _fmtDuration(minutes){
    if(minutes < 60) return `${minutes} min`;
    const hrs = minutes/60;
    if(hrs < 24) return `${hrs} hour${hrs===1?'':'s'}`;
    const days = hrs/24;
    return `${days} day${days===1?'':'s'}`;
  },
  _fmtWhen(iso){
    const d = new Date(iso);
    const now = Date.now();
    const diffMs = d.getTime() - now;
    const abs = Math.abs(diffMs);
    const past = diffMs < 0;
    const fmt = (n, u) => `${n} ${u}${n===1?'':'s'} ${past?'ago':'from now'}`;
    if(abs < 60*1000)          return past ? 'just now' : 'in a moment';
    if(abs < 3600*1000)        return fmt(Math.round(abs/60000), 'min');
    if(abs < 24*3600*1000)     return fmt(Math.round(abs/3600000), 'hour');
    if(abs < 7*24*3600*1000)   return fmt(Math.round(abs/86400000), 'day');
    return d.toLocaleString();
  },

  /* --- toast (non-blocking pop-up) --- */
  _closeToast(id){
    const el = document.getElementById('rem-toast-'+id);
    if(el) el.remove();
    reminders._shownIds.delete(id);
  },
  _snoozeOptions(){
    /* value = minutes */
    return [
      [60,    '1 hour'],
      [4*60,  '4 hours'],
      [8*60,  '8 hours'],
      [24*60, '1 day'],
      [3*24*60, '3 days'],
      [7*24*60, '1 week']
    ];
  },
  _showToast(r){
    if(reminders._shownIds.has(r.id)) return;   /* already on screen */
    reminders._shownIds.add(r.id);
    const wrap = document.getElementById('reminder-toasts');
    if(!wrap) return;
    const accountName = r.account?.business_name || '(unlinked account)';
    const snoozeOpts = reminders._snoozeOptions().map(([m,l]) => `<option value="${m}">Snooze ${l}</option>`).join('');
    const el = document.createElement('div');
    el.id = 'rem-toast-' + r.id;
    el.style.cssText = 'pointer-events:auto;background:var(--panel);border:1px solid var(--brand,#d4a017);border-left:4px solid var(--brand,#d4a017);border-radius:8px;padding:12px;box-shadow:0 6px 18px rgba(0,0,0,0.35);color:var(--text)';
    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:start;margin-bottom:6px">
        <div style="font-weight:600;font-size:14px">🔔 ${esc(r.title)}</div>
        <button onclick="reminders._closeToast('${r.id}')" title="Hide for now (will re-appear on next poll)"
                style="background:none;border:none;color:var(--muted);cursor:pointer;font-size:16px;line-height:1;padding:0;margin-left:4px">×</button>
      </div>
      <div class="muted" style="font-size:12px;margin-bottom:8px">${esc(accountName)} · ${reminders._fmtWhen(r.due_at)}</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="icon-btn primary" style="padding:4px 10px;font-size:13px" onclick="reminders.snooze('${r.id}', 60)">Snooze 1 hour</button>
        <select onchange="if(this.value){reminders.snooze('${r.id}', parseInt(this.value,10));}" style="padding:4px 6px;font-size:13px;background:var(--panel-2,var(--panel));border:1px solid var(--line);border-radius:6px;color:var(--text)">
          <option value="">Snooze longer…</option>
          ${snoozeOpts}
        </select>
        <button class="icon-btn" style="padding:4px 10px;font-size:13px" onclick="reminders.dismiss('${r.id}')">Dismiss</button>
      </div>
    `;
    wrap.appendChild(el);
  },

  /* --- polling ---
     Runs every 60s. Cheap RLS-scoped query, only rows for this user. */
  _startPolling(){
    if(reminders._pollTimer) return;
    reminders._pollTimer = setInterval(reminders._tick, 60*1000);
    /* Also fire once immediately after sign-in. */
    setTimeout(reminders._tick, 3000);
  },
  _stopPolling(){
    if(reminders._pollTimer){ clearInterval(reminders._pollTimer); reminders._pollTimer = null; }
    reminders._shownIds.clear();
    const wrap = document.getElementById('reminder-toasts');
    if(wrap) wrap.innerHTML = '';
  },
  async _tick(){
    /* Only poll while signed in. */
    const sess = await sb.auth.getSession();
    if(!sess.data.session){ reminders._stopPolling(); return; }
    const active = await reminders._fetch(false);
    active.filter(reminders._isDueNow).forEach(reminders._showToast);
    reminders._updateBadge(active);
  },

  /* --- nav badge --- */
  _updateBadge(list){
    const badge = document.getElementById('nav-reminders-badge');
    if(!badge) return;
    const doIt = (items) => {
      const n = items.filter(reminders._isDueNow).length;
      if(n > 0){ badge.textContent = n; badge.classList.remove('hide'); }
      else     { badge.textContent = '';  badge.classList.add('hide'); }
    };
    if(list){ doIt(list); return; }
    reminders._fetch(false).then(doIt);
  },

  /* --- sidebar view --- */
  async render(){
    const wrap = document.getElementById('rem-list');
    if(!wrap) return;
    const showDismissed = document.getElementById('rem-show-dismissed')?.checked || false;
    const list = await reminders._fetch(showDismissed);
    if(!list.length){
      wrap.innerHTML = '<div class="muted">No reminders yet. Open an account → Call / visit log → Set a reminder.</div>';
      return;
    }
    wrap.innerHTML = list.map(r => {
      const acc = r.account?.business_name || '(unlinked)';
      const eff = reminders._effectiveDue(r);
      const dueLabel = new Date(eff).toLocaleString();
      const rel = reminders._fmtWhen(new Date(eff).toISOString());
      let badge = '';
      if(r.dismissed_at){
        badge = `<span class="badge">Dismissed</span>`;
      } else if(eff <= Date.now()){
        badge = `<span class="badge err">Due now</span>`;
      } else if(r.snoozed_until && new Date(r.snoozed_until).getTime() > Date.now()){
        badge = `<span class="badge warn">Snoozed → ${new Date(r.snoozed_until).toLocaleString()}</span>`;
      } else {
        badge = `<span class="badge info">Upcoming</span>`;
      }
      const openBtn = r.account_id
        ? `<button class="icon-btn" onclick="accounts.open('${r.account_id}')">Open account</button>` : '';
      const dismissBtn = !r.dismissed_at
        ? `<button class="icon-btn ghost" onclick="reminders.dismiss('${r.id}').then(()=>reminders.render())">Dismiss</button>` : '';
      const delBtn = `<button class="icon-btn danger" onclick="reminders.remove('${r.id}')">✕</button>`;
      return `<div class="list-item">
        <div class="grow">
          <div class="title">${esc(r.title)} ${badge}</div>
          <div class="meta">${esc(acc)} · ${esc(dueLabel)} · ${esc(rel)}</div>
        </div>
        ${openBtn}${dismissBtn}${delBtn}
      </div>`;
    }).join('');
  },

  /* --- in-account section ---
     Renders a small reminders list + "add" form right below the Call/visit
     log block in the account modal. */
  async renderAccountSection(accountId){
    const wrap = document.getElementById('acc-reminders');
    if(!wrap) return;
    const { data, error } = await sb.from('reminders')
      .select('id, title, due_at, snoozed_until, dismissed_at')
      .eq('account_id', accountId)
      .is('dismissed_at', null)
      .order('due_at', { ascending: true });
    if(error){ wrap.innerHTML = '<div class="muted">Could not load reminders.</div>'; return; }
    const rows = (data || []).map(r => {
      const eff = reminders._effectiveDue(r);
      const badge = eff <= Date.now() ? '<span class="badge err">Due now</span>'
                  : (r.snoozed_until && new Date(r.snoozed_until).getTime() > Date.now()
                     ? `<span class="badge warn">Snoozed</span>` : '<span class="badge info">Upcoming</span>');
      return `<div class="list-item">
        <div class="grow">
          <div>${esc(r.title)} ${badge}</div>
          <div class="meta">${new Date(eff).toLocaleString()} · ${reminders._fmtWhen(new Date(eff).toISOString())}</div>
        </div>
        <button class="icon-btn danger" onclick="reminders.remove('${r.id}','${accountId}')">✕</button>
      </div>`;
    }).join('');
    wrap.innerHTML = rows || '<div class="muted">No reminders yet for this account.</div>';
  },
  async addFromAccount(accountId){
    const title = (document.getElementById('rem-title')?.value || '').trim();
    const when  = document.getElementById('rem-when')?.value; /* datetime-local: YYYY-MM-DDTHH:mm */
    if(!title){ ui.toast('Enter a reminder title first.'); return; }
    if(!when){ ui.toast('Pick a date and time.'); return; }
    const dt = new Date(when); /* local → Date; toISOString will convert to UTC */
    if(isNaN(dt.getTime())){ ui.toast('Invalid date/time.'); return; }
    const created = await reminders.create({ account_id: accountId, title, due_at: dt.toISOString() });
    if(!created) return;
    document.getElementById('rem-title').value = '';
    document.getElementById('rem-when').value = '';
    reminders.renderAccountSection(accountId);
  }
};

/* ---------- SHOPIFY INTEGRATION (admin) ---------- */
const shopify = {
  mode(){ return window.REFLECT_CONFIG?.SHOPIFY_MODE || 'off'; },
  async call(action, payload){
    const session = await sb.auth.getSession();
    const token = session.data.session?.access_token;
    if(!token) throw new Error('Not signed in');
    const res = await fetch(window.REFLECT_CONFIG.SHOPIFY_SYNC_URL, {
      method:'POST',
      headers:{
        'Authorization':'Bearer '+token,
        'Content-Type':'application/json',
        'apikey': window.REFLECT_CONFIG.SUPABASE_KEY
      },
      body: JSON.stringify({ action, payload: payload||{} })
    });
    const body = await res.json();
    if(!res.ok || body.error) throw new Error(body.error || ('HTTP '+res.status));
    return body;
  },
  async render(){
    const statusEl = document.getElementById('shopify-status');
    const actionsEl = document.getElementById('shopify-actions');
    const logEl = document.getElementById('shopify-log');
    if(!statusEl) return;

    if(shopify.mode() !== 'live'){
      statusEl.innerHTML = '<div class="alert">⚙️ Shopify integration is built but <b>not activated</b>. To turn it on: run <code>shopify-prep.sql</code>, deploy the Edge Functions, set the SHOPIFY_* secrets, then set <code>SHOPIFY_MODE: \'live\'</code> in config.js. Full steps in SHOPIFY_SETUP.md.</div>';
      if(actionsEl) actionsEl.classList.add('hide');
      if(logEl) logEl.innerHTML = '';
      return;
    }
    if(actionsEl) actionsEl.classList.remove('hide');

    const connected = cache.settings.shopify_connected === true;
    const store = cache.settings.shopify_store_url || '';
    const lastSync = cache.settings.shopify_last_product_sync;
    const count = cache.settings.shopify_product_count || 0;
    statusEl.innerHTML = connected
      ? `<div class="alert ok">✓ Connected to <b>${esc(store)}</b>. ${count} products synced${lastSync?' · last sync '+new Date(lastSync).toLocaleString():''}.</div>`
      : '<div class="alert warn">Not yet synced. Click "Test connection" then "Sync products now".</div>';

    /* recent sync log */
    const { data } = await sb.from('shopify_sync_log').select('*').order('at',{ascending:false}).limit(8);
    if(logEl){
      logEl.innerHTML = (data && data.length)
        ? `<h3 style="margin:12px 0 6px;font-size:13px;color:var(--muted)">Recent activity</h3>` + data.map(r=>{
            const badge = r.status==='success' ? 'ok' : 'err';
            return `<div class="list-item"><div class="grow">
              <div class="title"><span class="badge ${badge}">${esc(r.status)}</span> ${esc(r.action)}</div>
              <div class="meta">${new Date(r.at).toLocaleString()}${r.detail?' · '+esc(JSON.stringify(r.detail).slice(0,120)):''}</div>
            </div></div>`;
          }).join('')
        : '';
    }
  },
  /* Persistent inline result — replaces the transient toast so admins
     can read the full error/success message at their own pace. Includes
     the timestamp so repeated clicks are distinguishable. */
  showResult(kind, text){
    const el = document.getElementById('shopify-status'); if(!el) return;
    const cls = kind === 'ok' ? 'ok' : (kind === 'warn' ? 'warn' : 'err');
    const icon = kind === 'ok' ? '✓' : (kind === 'warn' ? '⚠' : '✕');
    const time = new Date().toLocaleTimeString();
    /* pre wrap preserves line breaks in longer error messages */
    el.innerHTML = `<div class="alert ${cls}" style="white-space:pre-wrap;font-size:13px"><b>${icon} ${time}</b>\n${esc(text)}</div>`;
  },
  async testConnection(){
    ui.busy(true);
    shopify.showResult('warn', 'Testing connection to Shopify…');
    try{
      const r = await shopify.call('test_connection');
      const shop = r.shop || {};
      const lines = [
        `Connected to ${shop.name || 'Shopify store'}`,
        shop.domain ? `Domain: ${shop.domain}` : null,
        shop.currency ? `Currency: ${shop.currency}` : null,
        shop.plan ? `Plan: ${shop.plan}` : null,
        r.api_version ? `Shopify API version: ${r.api_version}` : null,
        r.auth_mode ? `Auth mode: ${r.auth_mode}` : null,
      ].filter(Boolean).join('\n');
      shopify.showResult('ok', lines);
    }catch(e){
      shopify.showResult('err', 'Test connection failed:\n' + (e?.message || String(e)));
      console.error(e);
    }
    ui.busy(false);
  },
  async syncProducts(){
    if(!confirm('Pull products + inventory from Shopify? This updates the CRM product catalog and stock levels.')) return;
    ui.busy(true);
    shopify.showResult('warn', 'Syncing products from Shopify…');
    try{
      const r = await shopify.call('pull_products');
      await ref.loadAll();
      const failed = Number(r.failed || 0);
      const changes = r.price_changes || [];
      const unmatched = r.unmatched_crm_skus || [];
      const lines = [`Synced ${r.upserted} products from Shopify. (${r.products_found} products / ${r.variants_found} variants found, ${r.skipped_no_sku} skipped for missing SKU.)`];
      if(changes.length) lines.push(`Prices updated from Shopify:\n` + changes.map(c => `  ${c.sku}: $${c.from} → $${c.to}`).join('\n'));
      /* SKU changes this sync carried over from Shopify, and anything it had to skip. */
      const renamed = r.sku_renamed || [];
      const replaced = r.sku_replaced || [];
      const noSku = r.skipped_no_sku_names || [];
      if(renamed.length) lines.push(`SKUs updated to match Shopify:\n` + renamed.map(x => `  ${x.from} → ${x.to}  (${x.name})`).join('\n'));
      if(replaced.length) lines.push(`SKUs replaced — the old product was switched off and kept for order history:\n` + replaced.map(x => `  ${x.from} → ${x.to}  (${x.name})`).join('\n'));
      if(noSku.length) lines.push(`Skipped because they have no SKU in Shopify:\n` + noSku.map(n => `  ${n}`).join('\n'));
      if(failed) lines.push(`${failed} product${failed===1?'':'s'} could NOT be saved and keep their old price/stock:\n` + (r.failed_samples || []).map(f => `  ${f.sku}: ${f.message}`).join('\n'));
      if(unmatched.length) lines.push(`${unmatched.length} CRM product${unmatched.length===1?'':'s'} had no matching Shopify variant (SKU not found in Shopify) and were NOT updated:\n` + unmatched.map(s => `  ${s}`).join('\n'));
      shopify.showResult(failed ? 'err' : (unmatched.length ? 'warn' : 'ok'), lines.join('\n\n'));
    }catch(e){
      shopify.showResult('err', 'Sync failed:\n' + (e?.message || String(e)));
      console.error(e);
    }
    ui.busy(false);
  },
  async registerWebhooks(){
    if(!confirm('Register webhooks in Shopify so the CRM auto-updates on inventory changes, product edits, and order events?\n\nSafe to run multiple times — existing subscriptions are detected and skipped.')) return;
    ui.busy(true);
    shopify.showResult('warn', 'Registering webhooks in Shopify…');
    try{
      const r = await shopify.call('register_webhooks');
      const created  = (r.results||[]).filter(x=>x.status==='created');
      const existing = (r.results||[]).filter(x=>x.status==='existing');
      const errors   = (r.results||[]).filter(x=>x.status==='error');
      const lines = [
        `Webhooks: ${created.length} created, ${existing.length} already existed, ${errors.length} failed.`,
        `Callback URL: ${r.callback_url || '(missing)'}`,
        '',
        ...created.map(x => `  + ${x.topic}`),
        ...existing.map(x => `  = ${x.topic} (already registered)`),
        ...errors.map(x => `  ✕ ${x.topic} — ${JSON.stringify(x.errors).slice(0,160)}`),
      ].join('\n');
      shopify.showResult(errors.length ? 'err' : 'ok', lines);
    }catch(e){
      shopify.showResult('err', 'Register webhooks failed:\n' + (e?.message || String(e)));
      console.error(e);
    }
    ui.busy(false);
  }
};

/* ---------- ADMIN MESSAGES (admin → reps) ---------- */
const messages = {
  async list(){
    const { data, error } = await sb.from('rep_messages').select('*').order('created_at',{ascending:false}).limit(100);
    if(error){ ui.err(error); return []; }
    return data || [];
  },
  async renderAdmin(){
    const wrap = document.getElementById('msg-list'); if(!wrap) return;
    const list = await messages.list();
    if(!list.length){ wrap.innerHTML='<div class="muted">No messages yet. Click "+ New message" to compose one.</div>'; return; }
    const kindIcon = {announcement:'📢', promo:'🏷', todo:'✅', message:'💬'};
    wrap.innerHTML = list.map(m=>{
      const rec = m.recipient_rep_id ? `to ${esc(m.recipient_rep_id)}` : 'broadcast (all reps)';
      const statusBadge = m.archived
        ? '<span class="badge">archived</span>'
        : (m.expires_at && new Date(m.expires_at) < new Date() ? '<span class="badge">expired</span>' : '<span class="badge ok">active</span>');
      return `<div class="list-item">
        <div class="grow">
          <div class="title">${kindIcon[m.kind]||'📌'} ${esc(m.title || m.body.slice(0,60))} <span class="badge info">${esc(m.kind)}</span> ${statusBadge}</div>
          <div class="meta">${esc(rec)} · ${new Date(m.created_at).toLocaleString()}${m.expires_at?' · expires '+new Date(m.expires_at).toLocaleDateString():''}</div>
          ${m.title ? `<div style="margin-top:4px;font-size:13px;color:var(--muted)">${esc(m.body)}</div>` : ''}
        </div>
        <button class="icon-btn" onclick="messages.toggleArchive('${m.id}', ${!m.archived})">${m.archived?'Restore':'Archive'}</button>
        <button class="icon-btn danger" onclick="messages.remove('${m.id}')">✕</button>
      </div>`;
    }).join('');
  },
  openNew(){
    const repOpts = cache.reps
      .filter(r=>r.rep_id && !r.disabled)
      .map(r=>`<option value="${esc(r.rep_id)}">${esc(r.name||r.email)} (${esc(r.rep_id)})</option>`).join('');
    ui.modal(`
      <h3>New message</h3>
      <div class="grid-2">
        <div><label>Kind</label>
          <select id="m-kind">
            <option value="announcement">📢 Announcement</option>
            <option value="promo">🏷 Promo to push</option>
            <option value="todo">✅ To-do</option>
            <option value="message">💬 1-on-1 message</option>
          </select>
        </div>
        <div><label>Send to</label>
          <select id="m-rep">
            <option value="">All reps (broadcast)</option>
            ${repOpts}
          </select>
        </div>
        <div style="grid-column:1/-1"><label>Title (optional)</label><input id="m-title" placeholder="e.g. Q3 push for med spas"/></div>
        <div style="grid-column:1/-1"><label>Body <span style="color:var(--brand)">*</span></label><textarea id="m-body" rows="4" placeholder="What you want them to see..."></textarea></div>
        <div><label>Expires (optional)</label><input id="m-expires" type="date"/></div>
      </div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="messages.save()">Send</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
  },
  async save(){
    const get = i => (document.getElementById(i)?.value||'').trim();
    const body = get('m-body');
    if(!body){ ui.toast('Message body required'); return; }
    const userR = await sb.auth.getUser();
    const exp = get('m-expires');
    const payload = {
      sender_id: userR.data.user?.id || null,
      recipient_rep_id: get('m-rep') || null,
      kind: get('m-kind') || 'announcement',
      title: get('m-title') || null,
      body,
      expires_at: exp ? new Date(exp + 'T23:59:59').toISOString() : null
    };
    const r = await sb.from('rep_messages').insert(payload);
    if(r.error){ ui.err(r.error); return; }
    ui.closeModal();
    ui.toast(payload.recipient_rep_id ? 'Message sent to ' + payload.recipient_rep_id : 'Broadcast sent to all reps');
    messages.renderAdmin();
    dashboard.render();
  },
  async toggleArchive(id, archived){
    const r = await sb.from('rep_messages').update({archived}).eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    if(!r.data || r.data.length === 0){ ui.toast('Nothing changed — check your admin role.'); return; }
    messages.renderAdmin();
    dashboard.render();
  },
  async remove(id){
    if(!confirm('Delete this message permanently?')) return;
    const r = await sb.from('rep_messages').delete().eq('id', id).select();
    if(r.error){ ui.err(r.error); return; }
    if(!r.data || r.data.length === 0){ ui.toast('Delete did not go through — check your admin role.'); return; }
    messages.renderAdmin();
    dashboard.render();
  }
};

/* ---------- ADMIN ---------- */
/* ---------- MEDIA PORTAL ACCESS (admin tab) ----------
   Standalone management view for every portal_access row across every
   account. Per-account editing still lives in the account edit modal
   (see accounts._renderPortalAccess) — this is the admin-wide view. */
const portalAccess = {
  async render(){
    const wrap = document.getElementById('portal-access-admin-list');
    if(!wrap) return;
    if(!auth.isAdmin()){
      wrap.innerHTML = '<div class="muted" style="font-size:12px">Admin only.</div>';
      return;
    }
    /* Pull direct portal_access rows AND, for every account that has
       at least one active portal_access row, all of its current
       contacts. Contact-sourced rows are flagged 'via contact' so
       admin knows they're derived from account_contacts, not entered
       into portal_access directly. */
    const paRes = await sb.from('portal_access')
      .select('id, email, disabled, added_at, account:accounts(id, account_number, business_name)')
      .order('added_at', { ascending: false });
    if(paRes.error){
      wrap.innerHTML = `<div class="muted" style="font-size:12px">Table missing. Run supabase/media-portal.sql.</div>`;
      return;
    }
    const paRows = paRes.data || [];
    if(!paRows.length){
      wrap.innerHTML = `<div class="muted" style="font-size:12px">No accounts authorized yet. Click "+ Add account" to grant access.</div>`;
      return;
    }

    const portalAccountIds = Array.from(new Set(
      paRows.filter(r => !r.disabled && r.account?.id).map(r => r.account.id)
    ));
    let contactRows = [];
    if(portalAccountIds.length){
      const ccRes = await sb.from('account_contacts')
        .select('id, email, name, title, created_at, account_id, account:accounts(id, account_number, business_name)')
        .in('account_id', portalAccountIds)
        .is('deleted_at', null)
        .not('email', 'is', null);
      contactRows = (ccRes.data || []).filter(c => c.email && c.email.trim());
    }

    /* Dedupe: if a contact's email is already in portal_access for
       the same account, skip the contact row (direct row wins — it
       has Revoke/Delete controls). */
    const directKey = (accId, email) => `${accId}|${(email||'').toLowerCase().trim()}`;
    const directSet = new Set(
      paRows.filter(r => r.account?.id).map(r => directKey(r.account.id, r.email))
    );

    const display = [];
    for(const r of paRows){
      display.push({
        kind: 'direct',
        id: r.id,
        email: r.email,
        disabled: r.disabled,
        added_at: r.added_at,
        account: r.account,
        contact_name: null
      });
    }
    for(const c of contactRows){
      if(directSet.has(directKey(c.account_id, c.email))) continue;
      display.push({
        kind: 'contact',
        id: c.id,
        email: c.email.trim(),
        disabled: false,
        added_at: c.created_at,
        account: c.account,
        contact_name: c.name || null,
        contact_title: c.title || null
      });
    }
    /* Sort: group by account name, then direct rows first then contact rows */
    display.sort((a, b) => {
      const an = (a.account?.business_name || '').toLowerCase();
      const bn = (b.account?.business_name || '').toLowerCase();
      if(an !== bn) return an < bn ? -1 : 1;
      if(a.kind !== b.kind) return a.kind === 'direct' ? -1 : 1;
      return (a.email||'').localeCompare(b.email||'');
    });

    wrap.innerHTML = `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr style="border-bottom:1px solid var(--line);text-align:left">
        <th style="padding:8px 10px">Account</th>
        <th style="padding:8px 10px">Email</th>
        <th style="padding:8px 10px">Source</th>
        <th style="padding:8px 10px">Status</th>
        <th style="padding:8px 10px"></th>
      </tr></thead>
      <tbody>${display.map(r => {
        const accCell = r.account?.id
          ? `<a href="#" onclick="event.preventDefault();accounts.open('${r.account.id}')" style="color:var(--brand);text-decoration:underline;text-underline-offset:3px" title="Open account to add or change emails"><b>${esc(r.account.business_name || '(unnamed)')}</b> <span class="muted">${esc(r.account.account_number || '')}</span></a>`
          : `<span class="muted"><i>(deleted account)</i></span>`;
        const emailCell = r.kind === 'contact' && r.contact_name
          ? `${esc(r.email)} <span class="muted" style="font-size:11px">— ${esc(r.contact_name)}${r.contact_title?' · '+esc(r.contact_title):''}</span>`
          : esc(r.email);
        const sourceCell = r.kind === 'direct'
          ? '<span class="badge info" title="Entered directly in Media portal access">direct</span>'
          : '<span class="badge" title="From Additional contacts — delete the contact to revoke">via contact</span>';
        const statusCell = r.disabled
          ? '<span class="badge warn">revoked</span>'
          : '<span class="badge ok">active</span>';
        const actionsCell = r.kind === 'direct'
          ? `${r.disabled
              ? `<button class="icon-btn" style="padding:4px 10px;font-size:12px" onclick="portalAccess.enable(${r.id})">Re-enable</button>`
              : `<button class="icon-btn ghost" style="padding:4px 10px;font-size:12px" onclick="portalAccess.revoke(${r.id})">Revoke</button>`}
             <button class="icon-btn danger" style="padding:4px 10px;font-size:12px;margin-left:4px" onclick="portalAccess.remove(${r.id})" title="Permanently delete">✕</button>`
          : `<span class="muted" style="font-size:11px">Edit in the account's Additional contacts</span>`;
        return `<tr style="border-bottom:1px solid var(--line)">
          <td style="padding:8px 10px">${accCell}</td>
          <td style="padding:8px 10px">${emailCell}</td>
          <td style="padding:8px 10px">${sourceCell}</td>
          <td style="padding:8px 10px">${statusCell}</td>
          <td style="padding:8px 10px;white-space:nowrap">${actionsCell}</td>
        </tr>`;
      }).join('')}</tbody>
    </table></div>`;
  },

  _addState: { all: [], picked: null, emailsForPicked: [] },

  async openAdd(){
    if(!auth.isAdmin()){ ui.toast('Admin only.'); return; }
    const accs = (await accounts.list()) || [];
    portalAccess._addState.all = accs.map(a => {
      const contactHay = (a.contacts || []).map(c =>
        `${c.name||''} ${c.title||''} ${c.phone||''} ${c.email||''}`
      ).join(' ');
      const hay = normSearch([
        a.business_name, a.billing_name, a.account_number,
        a.business_city, a.business_state, a.business_street, a.business_zip,
        a.email, a.business_phone, a.cell, a.website,
        contactHay
      ].filter(Boolean).join(' '));
      /* Pre-compute the emails we'll grant access to for this account:
         the primary email + every non-deleted contact's email. */
      const emails = new Set();
      if(a.email) emails.add(String(a.email).trim().toLowerCase());
      (a.contacts || []).forEach(c => {
        if(c.email) emails.add(String(c.email).trim().toLowerCase());
      });
      return {
        id: a.id, number: a.account_number, name: a.business_name || '(unnamed)',
        city: a.business_city || '', hay, emails: Array.from(emails).filter(Boolean)
      };
    });
    portalAccess._addState.picked = null;
    portalAccess._addState.emailsForPicked = [];
    ui.modal(`
      <h3>Grant media portal access</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">Pick an account. The CRM will automatically authorize every email already on file for that account (primary + all contacts). Nothing to type.</p>
      <div class="row" style="gap:6px">
        <input id="pa-acc-search" placeholder="Search by business name, account #, city, email, contact…" oninput="portalAccess._filterOptions()" autocomplete="off" style="flex:1"/>
      </div>
      <div id="pa-acc-list" style="margin-top:6px;border:1px solid var(--line);border-radius:6px;max-height:260px;overflow-y:auto;background:rgba(0,0,0,0.08)"></div>
      <div class="muted" style="font-size:11px;margin-top:4px">Showing <span id="pa-acc-count">${accs.length}</span> of <b>${accs.length}</b></div>
      <div id="pa-acc-picked" style="margin-top:12px;padding:10px 12px;border:1px dashed var(--line);border-radius:6px;font-size:13px;color:var(--muted)">Pick an account above to see which emails will get access.</div>
      <div class="row" style="gap:8px;margin-top:14px;justify-content:flex-end">
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
        <button class="icon-btn primary" onclick="portalAccess.submitAdd()">Grant access</button>
      </div>
    `);
    portalAccess._filterOptions();
  },

  _filterOptions(){
    const raw = (document.getElementById('pa-acc-search')?.value || '').trim();
    const q = normSearch(raw);
    const words = q ? q.split(/\s+/).filter(Boolean) : [];
    const list = document.getElementById('pa-acc-list');
    const countEl = document.getElementById('pa-acc-count');
    if(!list) return;
    const matched = portalAccess._addState.all.filter(a =>
      !words.length || words.every(w => a.hay.includes(w))
    );
    const pickedId = portalAccess._addState.picked;
    if(!matched.length){
      list.innerHTML = `<div class="muted" style="padding:12px;font-size:12px;text-align:center">No matches.</div>`;
    } else {
      list.innerHTML = matched.slice(0, 300).map(a =>
        `<div onclick="portalAccess._pickAccount('${a.id}')" style="padding:8px 12px;border-bottom:1px solid var(--line);cursor:pointer;${pickedId===a.id?'background:rgba(191,90,42,0.25);':''}" onmouseover="this.style.background='rgba(191,90,42,0.15)'" onmouseout="this.style.background='${pickedId===a.id?'rgba(191,90,42,0.25)':'transparent'}'">
          <div style="font-size:13px"><b>${esc(a.number)}</b> — ${esc(a.name)}${a.city?` <span class="muted">· ${esc(a.city)}</span>`:''}</div>
        </div>`
      ).join('') + (matched.length > 300 ? `<div class="muted" style="padding:8px 12px;font-size:11px">+ ${matched.length - 300} more — narrow your search</div>` : '');
    }
    if(countEl) countEl.textContent = String(matched.length);
  },

  _pickAccount(id){
    portalAccess._addState.picked = id;
    const a = portalAccess._addState.all.find(x => x.id === id);
    portalAccess._addState.emailsForPicked = a?.emails || [];
    const pickedEl = document.getElementById('pa-acc-picked');
    if(pickedEl && a){
      if(a.emails.length){
        pickedEl.style.color = 'var(--ink)';
        pickedEl.style.borderStyle = 'solid';
        pickedEl.innerHTML = `<div><b>${esc(a.number)} — ${esc(a.name)}</b>${a.city?` <span class="muted">· ${esc(a.city)}</span>`:''}</div>
          <div class="muted" style="font-size:12px;margin-top:6px">Will authorize ${a.emails.length} email${a.emails.length===1?'':'s'}:</div>
          <div style="margin-top:4px;font-size:12px">${a.emails.map(e => esc(e)).join('<br/>')}</div>`;
      } else {
        pickedEl.style.color = 'var(--danger,#b53535)';
        pickedEl.style.borderStyle = 'solid';
        pickedEl.innerHTML = `<div><b>${esc(a.number)} — ${esc(a.name)}</b>${a.city?` <span class="muted">· ${esc(a.city)}</span>`:''}</div>
          <div style="font-size:12px;margin-top:6px">⚠ No emails on file for this account. Add an email to the account record (or a contact) first, then come back.</div>`;
      }
    }
    portalAccess._filterOptions();
  },

  async submitAdd(){
    const accId = portalAccess._addState.picked;
    const emails = portalAccess._addState.emailsForPicked || [];
    if(!accId){ ui.toast('Pick an account first.'); return; }
    if(!emails.length){ ui.toast('That account has no email on file. Add one to the account record or a contact first.'); return; }
    const userId = (await sb.auth.getUser()).data.user?.id;
    let added = 0, skipped = 0, failed = 0;
    for(const email of emails){
      const r = await sb.from('portal_access').insert({ account_id: accId, email, added_by: userId });
      if(!r.error){ added++; }
      else if(/duplicate key|unique constraint/i.test(r.error.message || '')) skipped++;
      else { failed++; console.warn('[portal access] insert failed', r.error); }
    }
    ui.closeModal();
    const parts = [];
    if(added) parts.push(`${added} authorized`);
    if(skipped) parts.push(`${skipped} already active`);
    if(failed) parts.push(`${failed} failed`);
    ui.toast(parts.join(' · ') || 'Nothing changed.');
    portalAccess.render();
  },

  async revoke(id){
    const r = await sb.from('portal_access').update({ disabled: true }).eq('id', id);
    if(r.error){ ui.err(r.error); return; }
    ui.toast('Revoked.');
    portalAccess.render();
  },

  async enable(id){
    const r = await sb.from('portal_access').update({ disabled: false }).eq('id', id);
    if(r.error){ ui.err(r.error); return; }
    ui.toast('Re-enabled.');
    portalAccess.render();
  },

  async remove(id){
    if(!confirm('Permanently delete this authorization? Use Revoke instead to keep the row for audit history.')) return;
    const r = await sb.from('portal_access').delete().eq('id', id);
    if(r.error){ ui.err(r.error); return; }
    ui.toast('Deleted.');
    portalAccess.render();
  }
};

const adminPanel = {
  /* One-shot backfill for legacy reps whose profile.rep_id is NULL
     (created before the auto-assign trigger existed). Runs every time
     admin opens the Reps tab; no-op when nothing needs patching. */
  async _backfillMissingRepIds(){
    try {
      const stale = await sb.from('profiles').select('id, email, name').is('rep_id', null);
      if(stale.error || !stale.data || !stale.data.length) return 0;
      const [profs, pend] = await Promise.all([
        sb.from('profiles').select('rep_id').not('rep_id', 'is', null),
        sb.from('pending_invites').select('rep_id').not('rep_id', 'is', null)
      ]);
      const usedNums = new Set(
        [...(profs.data||[]), ...(pend.data||[])]
          .map(x => { const m=/^R-(\d+)$/i.exec(String(x.rep_id||'')); return m?parseInt(m[1],10):0; })
          .filter(n => n > 0)
      );
      let next = 1;
      let patched = 0;
      for(const row of stale.data){
        while(usedNums.has(next)) next++;
        const newId = 'R-' + String(next).padStart(3, '0');
        const upd = await sb.from('profiles').update({ rep_id: newId }).eq('id', row.id);
        if(!upd.error){
          usedNums.add(next);
          patched++;
          console.log(`[REFLECT] Auto-assigned ${newId} to ${row.email}`);
        }
        next++;
      }
      return patched;
    } catch(_) { return 0; }
  },

  async renderRepsAndInvites(){
    /* Backfill legacy reps that predate the trigger, THEN load reps. */
    const patched = await adminPanel._backfillMissingRepIds();
    await profiles.loadReps();
    if(patched > 0){
      ui.toast(`Auto-assigned Rep IDs to ${patched} rep${patched===1?'':'s'} who were missing one.`);
    }
    const me = cache.me;

    /* Read search + filter (only present in the Reps view; safe defaults for admin view) */
    const search = normSearch(document.getElementById('reps-search')?.value || '');
    const searchWords = search ? search.split(/\s+/).filter(Boolean) : [];
    const filter = document.getElementById('reps-filter')?.value || 'all';

    /* Admin needs full rows (cell/address/commission) — reps_public doesn't include those. */
    const allReps = (cache.repsFull && cache.repsFull.length) ? cache.repsFull : (cache.reps || []);
    const filtered = allReps.filter(r => {
      if(filter === 'active'   && r.disabled) return false;
      if(filter === 'disabled' && !r.disabled) return false;
      if(filter === 'admin'    && r.role !== 'admin') return false;
      if(filter === 'rep'      && r.role !== 'rep') return false;
      if(!searchWords.length) return true;
      const hay = normSearch([r.name, r.email, r.rep_id, r.cell, r.city, r.state, r.zip, (r.territory||[]).join(' ')]
        .filter(Boolean).join(' '));
      return searchWords.every(w => hay.includes(w));
    });

    /* Stats (always reflect ALL reps, not the filtered subset) */
    const totalEl = document.getElementById('reps-stat-total');
    if(totalEl){
      const active = allReps.filter(r=>!r.disabled).length;
      const disabled = allReps.filter(r=>r.disabled).length;
      totalEl.textContent = allReps.length;
      document.getElementById('reps-stat-active').textContent = active;
      document.getElementById('reps-stat-disabled').textContent = disabled;
    }

    document.getElementById('rep-list').innerHTML = filtered.length ? filtered.map(r=>{
      const disabled = !!r.disabled;
      const isSelf = me && r.id === me.id;
      return `<div class="list-item" style="${disabled?'opacity:0.6':''}">
        <div class="grow">
          <div class="title">
            ${esc(r.name||r.email)}
            <span class="badge info">${esc(r.rep_id||'no rep id')}</span>
            <span class="badge ${r.role==='admin'?'ok':''}">${esc(r.role)}</span>
            ${disabled?'<span class="badge err">disabled</span>':''}
            ${isSelf?'<span class="badge">you</span>':''}
          </div>
          <div class="meta">${esc(r.email)}${r.cell?' · '+esc(r.cell):''}${(r.city||r.state)?' · '+esc([r.city, r.state].filter(Boolean).join(', ')):''} · commission ${r.commission||0}% · territory ${(r.territory||[]).join(', ')||'—'}</div>
        </div>
        <button class="icon-btn" onclick="adminPanel.openRepModal('${r.id}')">Edit</button>
        <button class="icon-btn" onclick="adminPanel.generateInviteLink('${esc(r.email).replace(/'/g,'&#39;')}')">🔗 Get link</button>
        <button class="icon-btn ghost" onclick="adminPanel.resetRepPassword('${esc(r.email).replace(/'/g,'&#39;')}')">Reset PW</button>
        ${isSelf ? '' : (disabled
          ? `<button class="icon-btn" onclick="adminPanel.enableRep('${r.id}')">Enable</button>`
          : `<button class="icon-btn danger" onclick="adminPanel.disableRep('${r.id}')">Disable</button>`)}
        ${isSelf ? '' : `<button class="icon-btn danger" onclick="adminPanel.deleteRep('${r.id}', '${esc(r.email).replace(/'/g,'&#39;')}', '${esc(r.name||r.email).replace(/'/g,'&#39;')}')">Delete</button>`}
      </div>`;
    }).join('') : `<div class="muted">${search||filter!=='all' ? 'No reps match the search/filter.' : 'No reps yet.'}</div>`;

    /* pending invites */
    const inviteWrap = document.getElementById('invite-list');
    if(inviteWrap){
      const invites = await adminPanel.loadInvites();
      const pendingStatEl = document.getElementById('reps-stat-pending');
      if(pendingStatEl) pendingStatEl.textContent = invites.length;
      inviteWrap.innerHTML = invites.length ? invites.map(i=>`
        <div class="list-item">
          <div class="grow">
            <div class="title">${esc(i.email)} <span class="badge warn">${esc(i.rep_id||'no rep id')}</span> <span class="badge">${esc(i.role)}</span></div>
            <div class="meta">Will become: ${esc(i.name||'(name from email)')} · commission ${i.commission||0}% · invited ${new Date(i.created_at).toLocaleDateString()}</div>
          </div>
          <button class="icon-btn primary" onclick="adminPanel.generateInviteLink('${esc(i.email).replace(/'/g,'&#39;')}')">🔗 Get link</button>
          <button class="icon-btn" onclick="adminPanel.openInviteModal('${esc(i.email).replace(/'/g,'&#39;')}')">Edit</button>
          <button class="icon-btn danger" onclick="adminPanel.cancelInvite('${esc(i.email).replace(/'/g,'&#39;')}')">Cancel</button>
        </div>`).join('') : '<div class="muted" style="font-size:13px">No pending invites. New reps you add via "+ Add rep" appear here until they sign up.</div>';
    }
  },
  async render(){
    /* Admin tab no longer renders reps directly (moved to Reps tab),
       but other modules (messages, etc.) rely on the rep cache. */
    await profiles.loadReps();

    /* types */
    document.getElementById('type-list').innerHTML =
      cache.accountTypeList().map(t=>`<span class="badge info" style="padding:6px 10px">${esc(t)} <a href="#" onclick="adminPanel.removeType('${esc(t)}');return false" style="margin-left:6px;color:#971c1c">✕</a></span>`).join('');
    /* settings */
    document.getElementById('set-ship').value = ref.shipDefault();
    /* Shown and entered as a percentage; see _parseTaxPct. The field and
       its label are adjusted here so index.html needs no change. */
    const taxEl = document.getElementById('set-tax');
    taxEl.type = 'text'; taxEl.inputMode = 'decimal'; taxEl.placeholder = 'e.g. 8.81';
    const taxLbl = taxEl.parentElement ? taxEl.parentElement.querySelector('label') : null;
    if(taxLbl) taxLbl.textContent = 'Default tax rate (%)';
    taxEl.value = adminPanel._taxPctText(ref.taxRateDefault());
    document.getElementById('set-taxlbl').value = ref.taxLabelDefault();
    document.getElementById('set-disc').value = ref.highDiscPct();
    document.getElementById('set-reorder').value = ref.reorderDays();
    document.getElementById('set-stock').value = ref.lowStock();
    /* products */
    productsAdmin.render();
    /* audit log */
    auditLog.render();
    /* sql runner history (lazy — only if the section is present in DOM) */
    try { sqlRunner.renderHistory(); } catch(_){}
    /* messages */
    messages.renderAdmin();
    /* portal access */
    try { portalAccess.render(); } catch(_){}
    /* shopify */
    shopify.render();
  },
  async loadInvites(){
    const { data, error } = await sb.from('pending_invites').select('*').order('created_at',{ascending:false});
    if(error){ return []; }
    return data || [];
  },
  async openRepModal(id){
    /* Admin edit needs the full profile (address, cell, commission, tax_id).
       cache.reps is the reps_public view (public columns only); use cache.repsFull. */
    const full = (cache.repsFull && cache.repsFull.length) ? cache.repsFull : cache.reps;
    const r = id ? full.find(x=>x.id===id) : null;
    const isNew = !r;

    /* Build the Rep ID dropdown from every rep + pending invite currently
       in the system. Sequential R-001 through max(existing)+5, with taken
       slots disabled and labeled by owner. Prevents collisions at pick time. */
    const pendingRes = await sb.from('pending_invites').select('rep_id, email, name');
    const pendingList = pendingRes.data || [];
    const takenBy = {};
    full.forEach(x => { if(x.rep_id) takenBy[String(x.rep_id).toUpperCase()] = {name:x.name, email:x.email, kind:'rep'}; });
    pendingList.forEach(x => { if(x.rep_id) takenBy[String(x.rep_id).toUpperCase()] = {name:x.name, email:x.email, kind:'invite'}; });
    const usedNums = Object.keys(takenBy).map(k => { const m=/^R-(\d+)$/i.exec(k); return m?parseInt(m[1],10):0; }).filter(n=>n>0);
    const maxNum = usedNums.length ? Math.max(0, ...usedNums) : 0;
    const showUpTo = Math.max(10, maxNum + 5);
    const currentRepId = (r?.rep_id || '').toUpperCase();
    /* Pre-select: current rep's own ID for edits, first available for new. */
    let firstAvailable = null;
    for(let i=1; i<=showUpTo; i++){
      const cand = 'R-' + String(i).padStart(3, '0');
      if(!takenBy[cand]){ firstAvailable = cand; break; }
    }
    const preselect = isNew ? firstAvailable : (currentRepId || firstAvailable);
    const repIdOpts = [];
    for(let i=1; i<=showUpTo; i++){
      const cand = 'R-' + String(i).padStart(3, '0');
      const owner = takenBy[cand];
      const isCurrent = (cand === currentRepId);
      const isSelected = (cand === preselect);
      if(owner && !isCurrent){
        const who = owner.name || owner.email || '?';
        const marker = owner.kind === 'invite' ? 'pending' : 'taken';
        repIdOpts.push(`<option value="${cand}" disabled>${cand} — ${marker} (${esc(who)})</option>`);
      } else {
        const label = isCurrent ? `${cand} (this rep)` : `${cand} (available)`;
        repIdOpts.push(`<option value="${cand}" ${isSelected?'selected':''}>${label}</option>`);
      }
    }
    const repIdOptions = repIdOpts.join('');

    const prof = r || { email:'', name:'', rep_id:'', role:'rep', commission:20, territory:[], cell:'', company:'', street:'', city:'', state:'', zip:'' };
    ui.modal(`
      <h3>${isNew?'Add rep':'Edit '+esc(prof.name||prof.email)}</h3>
      ${isNew ? '<p class="muted" style="font-size:13px;margin:0 0 12px">If this email has already signed up, this updates their profile. If not, the settings are saved as a pending invite and applied automatically when they sign up.</p>' : ''}
      <div class="grid-2">
        <div><label>Email ${isNew?'':'<span class="muted" style="font-size:11px">(edit updates login)</span>'}</label><input id="r-email" type="email" value="${esc(prof.email)}" autocapitalize="none"/></div>
        <div><label>Full name</label><input id="r-name" value="${esc(prof.name||'')}"/></div>
        <div><label>Cell phone</label><input id="r-cell" type="tel" autocomplete="tel" inputmode="tel" placeholder="555-555-5555" value="${esc(prof.cell||'')}" onblur="normalizeUSPhone(this)"/></div>
        <div><label>Company (optional)</label><input id="r-company" value="${esc(prof.company||'')}"/></div>
        <div><label>Tax ID / EIN (optional)</label><input id="r-tax-id" value="${esc(prof.tax_id||'')}" placeholder="For 1099 purposes"/></div>
        <div></div>
        <div><label>Rep ID <span class="muted" style="font-size:11px">(pick from list, or type any custom ID on the right)</span></label>
          <div class="row" style="gap:6px;align-items:stretch">
            <select id="r-repid" style="flex:1">${repIdOptions}</select>
            <input id="r-repid-custom" placeholder="Or R-###" style="width:110px" title="Type a custom Rep ID here to override the dropdown selection"/>
          </div>
        </div>
        <div><label>Role</label>
          <select id="r-role">
            <option value="rep" ${prof.role==='rep'?'selected':''}>rep</option>
            <option value="admin" ${prof.role==='admin'?'selected':''}>admin</option>
          </select>
        </div>
        <div><label>Commission %</label><input id="r-comm" type="number" step="0.1" value="${prof.commission ?? 20}"/></div>
        <div><label>Territory (comma-separated)</label><input id="r-terr" value="${esc((prof.territory||[]).join(', '))}" placeholder="Denver Metro, Boulder, Colorado Springs"/></div>
        <div style="grid-column:1/-1"><label>Street address</label><input id="r-street" value="${esc(prof.street||'')}"/></div>
        <div><label>City</label><input id="r-city" value="${esc(prof.city||'')}"/></div>
        <div><label>State</label><select id="r-state">${usStateOptions(prof.state)}</select></div>
        <div><label>ZIP</label><input id="r-zip" value="${esc(prof.zip||'')}"/></div>
        <div style="grid-column:1/-1;padding:10px;border:1px solid var(--line);background:rgba(212,160,23,0.08);border-radius:8px;margin-top:6px">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input id="r-testmode" type="checkbox" ${prof.test_mode?'checked':''} style="width:auto"/>
            <span>🧪 <b>Test mode</b> — orders this rep finalizes will NOT push to Shopify. Use this for reps who are learning the system so they can't accidentally send real invoices.</span>
          </label>
        </div>
      </div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="adminPanel.saveRep('${id||''}', ${isNew})">Save</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
  },
  async openInviteModal(email){
    const inv = (await adminPanel.loadInvites()).find(i=>i.email===email);
    if(!inv) return;
    ui.modal(`
      <h3>Edit pending invite — ${esc(inv.email)}</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">These settings will apply when this person signs up at the CRM URL.</p>
      <div class="grid-2">
        <div><label>Email</label><input id="r-email" value="${esc(inv.email)}" disabled/></div>
        <div><label>Name</label><input id="r-name" value="${esc(inv.name||'')}"/></div>
        <div><label>Rep ID</label><input id="r-repid" value="${esc(inv.rep_id||'')}" placeholder="R-002"/></div>
        <div><label>Role</label>
          <select id="r-role">
            <option value="rep" ${inv.role==='rep'?'selected':''}>rep</option>
            <option value="admin" ${inv.role==='admin'?'selected':''}>admin</option>
          </select>
        </div>
        <div><label>Commission %</label><input id="r-comm" type="number" step="0.1" value="${inv.commission ?? 20}"/></div>
        <div><label>Territory (comma-separated)</label><input id="r-terr" value="${esc((inv.territory||[]).join(', '))}" placeholder="Denver Metro, Boulder, Colorado Springs"/></div>
      </div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="adminPanel.saveInvite('${esc(inv.email).replace(/'/g,'&#39;')}')">Save</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
  },
  async saveRep(id, isNew){
    const get = i => (document.getElementById(i)?.value || '');
    const email = get('r-email').trim().toLowerCase();
    const testMode = !!document.getElementById('r-testmode')?.checked;
    /* Rep ID is REQUIRED at save time. Prefer the custom-text override
       if the admin typed anything there; otherwise use the dropdown
       selection. If both are blank (shouldn't happen — dropdown always
       has a selection), fall back to next-available. */
    const customVal = (document.getElementById('r-repid-custom')?.value || '').trim().toUpperCase();
    let repIdValue = customVal || get('r-repid').trim().toUpperCase();
    if(!repIdValue){
      const next = await adminPanel._nextAvailableRepId();
      repIdValue = next || '';
    }
    if(repIdValue){
      const dupRep = (cache.repsFull||cache.reps||[]).find(x => x.id !== id && (x.rep_id||'').toUpperCase() === repIdValue);
      if(dupRep){
        alert(`Rep ID ${repIdValue} is already assigned to ${dupRep.name || dupRep.email}. Please pick a different Rep ID.`);
        return;
      }
    }
    const payload = {
      name: get('r-name').trim(),
      rep_id: repIdValue || null,
      role: get('r-role'),
      commission: parseFloat(get('r-comm')||'0') || 0,
      territory: get('r-terr').split(',').map(x=>x.trim()).filter(Boolean),
      cell: get('r-cell').trim() || null,
      company: get('r-company').trim() || null,
      tax_id: get('r-tax-id').trim() || null,
      street: get('r-street').trim() || null,
      city: get('r-city').trim() || null,
      state: get('r-state').trim() || null,
      zip: get('r-zip').trim() || null,
      test_mode: testMode
    };
    if(!isNew){
      /* Check if email changed. If so, we need to update auth.users
         (via Edge Function) as well as the profiles table. */
      const currentProf = (cache.repsFull||cache.reps||[]).find(x=>x.id===id);
      const oldEmail = (currentProf?.email || '').trim().toLowerCase();
      const emailChanged = email && email !== oldEmail;

      if(emailChanged){
        if(!confirm(`Change ${oldEmail}'s email to ${email}?\n\nThis updates their login. They'll need to sign in with the new email going forward. A fresh sign-in link will be generated automatically.`)) return;
        const inviteUrlBase = window.REFLECT_CONFIG?.ADMIN_INVITE_URL;
        if(!inviteUrlBase){ ui.toast('ADMIN_INVITE_URL not set — cannot update email.'); return; }
        try{
          const session = await sb.auth.getSession();
          const token = session.data.session?.access_token;
          const res = await fetch(inviteUrlBase, {
            method:'POST',
            headers:{
              'Authorization':'Bearer '+token,
              'Content-Type':'application/json',
              'apikey': window.REFLECT_CONFIG.SUPABASE_KEY
            },
            body: JSON.stringify({ mode:'update_email', user_id: id, email, redirect_to: location.origin + location.pathname })
          });
          const data = await res.json();
          if(!res.ok || data.error){
            ui.err(new Error('Email change failed: ' + (data.error || 'HTTP '+res.status) + '. Redeploy the admin-invite Edge Function so it supports mode:update_email.'));
            return;
          }
          /* Auth + profiles.email now updated by the Edge Function.
             Update the rest of the profile fields (payload minus email is fine — email was updated separately). */
          const q = await sb.from('profiles').update(payload).eq('id', id);
          if(q.error){ ui.err(q.error); return; }
          ui.closeModal();
          ui.toast(`Email changed to ${email}. Fresh sign-in link ready.`);
          /* Show the new invite link modal so admin can send it */
          const firstName = (payload.name||'').trim().split(/\s+/)[0]||'';
          if(data.invite_url) adminPanel.showInviteLinkModal(email, data.invite_url, false, firstName);
          adminPanel.renderRepsAndInvites();
          return;
        } catch(e){ ui.err(e); return; }
      }

      /* No email change — plain profile update */
      const q = await sb.from('profiles').update(payload).eq('id', id);
      if(q.error){ ui.err(q.error); return; }
      ui.closeModal(); ui.toast('Saved'); adminPanel.renderRepsAndInvites();
      return;
    }
    if(!email){ ui.toast('Email required'); return; }
    /* Does this email already have a profile? If so update; else upsert pending invite */
    const ex = await sb.from('profiles').select('id').ilike('email', email).maybeSingle();
    if(ex.data){
      const q = await sb.from('profiles').update(payload).eq('id', ex.data.id);
      if(q.error){ ui.err(q.error); return; }
      ui.closeModal(); ui.toast('Existing user — profile updated.'); adminPanel.renderRepsAndInvites();
      return;
    }
    /* Upsert pending invite */
    const me = (await sb.auth.getUser()).data.user;
    const q = await sb.from('pending_invites').upsert({
      email, ...payload, invited_by: me?.id || null
    });
    if(q.error){ ui.err(q.error); return; }
    ui.closeModal();
    ui.toast(`Invite saved for ${email}. Generating one-click sign-in link…`);
    /* Generate a magic-link URL for this rep. Admin can copy + send it
       however (text/email/Slack). Rep clicks → auto signed in. */
    await adminPanel.generateInviteLink(email);
    adminPanel.renderRepsAndInvites();
  },

  /* Calls the admin-invite Edge Function to (1) create the auth user
     if new and (2) return a one-click magic-link URL. Displays it in a
     modal with a copy button. Looks up the rep's name from
     pending_invites or profiles so the message can be personalized. */
  /* Compute the next available R-### by scanning existing rep_ids on both
     live profiles and pending invites. Shared by openRepModal and
     generateInviteLink so both stay in sync. */
  async _nextAvailableRepId(){
    /* Prefer the server-side atomic allocator (audit-final-fixes.sql) so
       two concurrent admins never end up with the same rep_id. If the RPC
       isn't installed yet (migration not run) fall back to the local
       max-plus-one calculation — race exists but is a rare corner case. */
    try {
      const rpc = await sb.rpc('allocate_next_rep_id');
      if(rpc.error === null && rpc.data) return rpc.data;
    } catch(_) { /* fall through to local calc */ }
    try {
      const [profs, pend] = await Promise.all([
        sb.from('profiles').select('rep_id'),
        sb.from('pending_invites').select('rep_id')
      ]);
      const allIds = [
        ...((profs.data || []).map(x => x.rep_id)),
        ...((pend.data || []).map(x => x.rep_id))
      ];
      const nums = allIds.map(v => {
        const m = /^R-(\d+)$/i.exec(String(v || ''));
        return m ? parseInt(m[1], 10) : 0;
      });
      const max = nums.length ? Math.max(0, ...nums) : 0;
      return 'R-' + String(max + 1).padStart(3, '0');
    } catch(_) { return null; }
  },

  async generateInviteLink(email){
    const url = window.REFLECT_CONFIG?.ADMIN_INVITE_URL;
    if(!url){ ui.toast('ADMIN_INVITE_URL not set in config.js.'); return; }
    ui.busy(true);
    try{
      /* If this rep already has a profile but no Rep ID, assign one now.
         The DB trigger only fires on first signup — existing profiles
         without a rep_id would otherwise stay broken until an admin
         manually edited them. This closes that gap for every invite. */
      const existing = await sb.from('profiles').select('id, rep_id').ilike('email', email).maybeSingle();
      if(existing.data && !existing.data.rep_id){
        const nextId = await adminPanel._nextAvailableRepId();
        if(nextId){
          const upd = await sb.from('profiles').update({ rep_id: nextId }).eq('id', existing.data.id);
          if(!upd.error){
            ui.toast(`Assigned Rep ID ${nextId} to ${email}.`);
          }
        }
      }

      /* Fetch the rep's name so the SMS/email can be personalized. */
      let repName = '';
      const inv = await sb.from('pending_invites').select('name').ilike('email', email).maybeSingle();
      if(inv.data?.name){
        repName = inv.data.name;
      } else {
        const prof = await sb.from('profiles').select('name').ilike('email', email).maybeSingle();
        if(prof.data?.name) repName = prof.data.name;
      }
      const firstName = (repName || '').trim().split(/\s+/)[0] || '';

      const session = await sb.auth.getSession();
      const token = session.data.session?.access_token;
      if(!token){ ui.toast('Sign in required.'); ui.busy(false); return; }
      const res = await fetch(url, {
        method:'POST',
        headers:{
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/json',
          'apikey': window.REFLECT_CONFIG.SUPABASE_KEY
        },
        body: JSON.stringify({ email, redirect_to: location.origin + location.pathname })
      });
      const data = await res.json();
      ui.busy(false);
      if(!res.ok || data.error){
        ui.err(new Error('Invite link generation failed: ' + (data.error || 'HTTP '+res.status) + '. Deploy the admin-invite Edge Function first (supabase/functions/admin-invite/index.ts).'));
        return;
      }
      adminPanel.showInviteLinkModal(email, data.invite_url, data.is_new_user, firstName);
    } catch(e){
      ui.busy(false);
      ui.err(e);
    }
  },

  /* Persistent modal — shows the invite URL big and copyable.
     Personalizes the SMS/email body with the rep's first name if we have it. */
  showInviteLinkModal(email, url, isNewUser, firstName){
    const greet = firstName ? `Hi ${firstName}` : 'Hi';
    /* Short, plain-language default that assumes zero technical background.
       Deliberately doesn't mention "magic link" or "authentication" — just
       "tap here." No password. No sign-up form. Just tap. */
    const smsBody = `${greet}! You've been invited to the Reflect Co CRM. Tap the link below to sign in — no password needed:\n\n${url}\n\nThis link works one time only. Save this page as a bookmark once you're in so you can come back easily.`;
    const emailSubject = 'Your Reflect Co CRM sign-in link';
    const emailBody = `${greet},\n\nYou've been invited to the Reflect Co CRM. Just tap the link below and you'll be signed in automatically — no password, no sign-up form.\n\n${url}\n\nOnce you're in, save the page as a bookmark (or add to your phone's Home Screen) so you can come back later. The next time you visit, either use the same link or click "Email me a sign-in link" on the login page.\n\nIf the link doesn't work, tell Dan and he'll send a fresh one.\n\nThanks!`;
    const mailtoUrl = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(emailSubject)}&body=${encodeURIComponent(emailBody)}`;
    const smsUrl = `sms:?&body=${encodeURIComponent(smsBody)}`;
    ui.modal(`
      <h3>Sign-in link ready ${firstName?'for '+esc(firstName):''}</h3>
      <p style="font-size:13px;margin:0 0 8px">
        Send this to <b>${esc(email)}</b>. When they tap it, they're in — no password, no sign-up form.
        ${isNewUser ? '' : '<br><span class="muted" style="font-size:12px">(User already existed — this is a fresh sign-in link.)</span>'}
      </p>
      <div class="row" style="gap:8px;margin-bottom:12px;flex-wrap:wrap">
        <a class="icon-btn primary" href="${esc(smsUrl)}" style="text-decoration:none">📱 Send via Text</a>
        <a class="icon-btn primary" href="${esc(mailtoUrl)}" style="text-decoration:none">✉️ Send via Email</a>
        <button class="icon-btn" onclick="adminPanel._copyInviteLink()">📋 Copy link only</button>
      </div>
      <details>
        <summary style="cursor:pointer;font-size:12px;color:var(--muted)">Preview / manual link</summary>
        <label style="display:block;font-size:12px;color:var(--muted);margin:8px 0 4px">The one-click sign-in URL:</label>
        <textarea id="invite-url-ta" readonly rows="4" style="width:100%;font-family:monospace;font-size:11px;padding:8px;border-radius:6px;word-break:break-all;background:var(--panel-2);border:1px solid var(--line);color:var(--ink)">${esc(url)}</textarea>
        <label style="display:block;font-size:12px;color:var(--muted);margin:12px 0 4px">SMS message that will be pre-filled:</label>
        <textarea readonly rows="6" style="width:100%;font-family:inherit;font-size:12px;padding:8px;border-radius:6px;background:var(--panel-2);border:1px solid var(--line);color:var(--ink)">${esc(smsBody)}</textarea>
      </details>
      <div class="row" style="gap:8px;margin-top:12px">
        <div class="grow"></div>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Close</button>
      </div>
      <p class="muted" style="font-size:11px;margin-top:12px">
        ⚠ Link is single-use and expires in ~1 hour. If the rep doesn't tap it in time, click <b>🔗 Get link</b> on their row for a fresh one.
      </p>
    `);
  },

  _copyInviteLink(){
    const ta = document.getElementById('invite-url-ta');
    if(!ta) return;
    ta.select();
    try{
      navigator.clipboard.writeText(ta.value).then(
        () => ui.toast('✓ Link copied — paste into text/email/Slack'),
        () => { document.execCommand('copy'); ui.toast('✓ Link copied'); }
      );
    } catch(_){ document.execCommand('copy'); ui.toast('✓ Link copied'); }
  },
  async saveInvite(email){
    const get = i => document.getElementById(i).value;
    const payload = {
      email,
      name: get('r-name').trim(),
      rep_id: get('r-repid').trim() || null,
      role: get('r-role'),
      commission: parseFloat(get('r-comm')||'0') || 0,
      territory: get('r-terr').split(',').map(x=>x.trim()).filter(Boolean)
    };
    const q = await sb.from('pending_invites').upsert(payload).select();
    if(q.error){ ui.err(q.error); return; }
    if(!q.data || q.data.length === 0){ ui.toast('Save did not go through — check your admin role.'); return; }
    ui.closeModal(); ui.toast('Invite updated'); adminPanel.renderRepsAndInvites();
  },
  async cancelInvite(email){
    if(!confirm(`Cancel invite for ${email}?`)) return;
    const q = await sb.from('pending_invites').delete().eq('email', email).select();
    if(q.error){ ui.err(q.error); return; }
    if(!q.data || q.data.length === 0){ ui.toast('Cancel did not go through — check your admin role.'); return; }
    ui.toast('Invite cancelled'); adminPanel.renderRepsAndInvites();
  },
  async disableRep(id){
    if(!confirm('Disable this rep? They will not be able to sign in, but their data stays for history.')) return;
    const q = await sb.from('profiles').update({ disabled: true }).eq('id', id).select();
    if(q.error){ ui.err(q.error); return; }
    if(!q.data || q.data.length === 0){ alert('Disable did not go through — check your admin role.'); return; }
    ui.toast('Disabled'); adminPanel.renderRepsAndInvites();
  },
  async enableRep(id){
    const q = await sb.from('profiles').update({ disabled: false }).eq('id', id).select();
    if(q.error){ ui.err(q.error); return; }
    if(!q.data || q.data.length === 0){ alert('Enable did not go through — check your admin role.'); return; }
    ui.toast('Re-enabled'); adminPanel.renderRepsAndInvites();
  },
  async resetRepPassword(email){
    if(!confirm(`Send password reset email to ${email}?`)) return;
    const { error } = await sb.auth.resetPasswordForEmail(email, {
      redirectTo: location.origin + location.pathname + '#reset'
    });
    if(error){ ui.err(error); return; }
    ui.toast('Reset email sent to ' + email);
  },
  /* Hard delete: removes the auth user AND the profile (via FK cascade).
     Historical orders/accounts stay but lose rep attribution (rep_id
     text stays; the FK is on created_by uuid with set null).
     Uses the admin-invite Edge Function's delete_user mode which
     requires service_role. */
  async deleteRep(id, email, name){
    const label = name || email;
    if(!confirm(`Permanently delete ${label}?\n\nThis removes their login and profile. Historical orders/accounts they created stay in the system but their user reference is set to null. This cannot be undone.\n\nType "delete" to confirm.`)) return;
    const confirmText = prompt(`To confirm deletion of ${label}, type: delete`);
    if((confirmText||'').trim().toLowerCase() !== 'delete'){ ui.toast('Delete cancelled — text did not match.'); return; }
    const url = window.REFLECT_CONFIG?.ADMIN_INVITE_URL;
    if(!url){ ui.toast('ADMIN_INVITE_URL not set — cannot delete via UI. Use SQL fallback.'); return; }
    ui.busy(true);
    try{
      const session = await sb.auth.getSession();
      const token = session.data.session?.access_token;
      const res = await fetch(url, {
        method:'POST',
        headers:{
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/json',
          'apikey': window.REFLECT_CONFIG.SUPABASE_KEY
        },
        body: JSON.stringify({ mode:'delete_user', user_id: id, email })
      });
      const data = await res.json();
      ui.busy(false);
      if(!res.ok || data.error){
        ui.err(new Error('Delete failed: ' + (data.error || 'HTTP '+res.status) + '. If the Edge Function needs redeploying, tell Dan.'));
        return;
      }
      ui.toast(`${label} deleted permanently.`);
      adminPanel.renderRepsAndInvites();
    } catch(e){
      ui.busy(false);
      ui.err(e);
    }
  },
  async addType(){
    const t = document.getElementById('new-type').value.trim(); if(!t) return;
    const q = await sb.from('account_types').upsert({name:t, sort_order:50});
    if(q.error){ ui.err(q.error); return; }
    document.getElementById('new-type').value='';
    await ref.loadAll();
    adminPanel.render();
  },
  async removeType(t){
    const q = await sb.from('account_types').delete().eq('name', t);
    if(q.error){ ui.err(q.error); return; }
    await ref.loadAll();
    adminPanel.render();
  },
  /* Default tax rate: shown and typed as a PERCENTAGE ("8.81" or "8.81%"),
     stored as the multiplier the order math uses (0.0881). So typing 10%
     stores 0.10, and tax = taxable amount × 0.10. */
  _taxPctText(rate){
    const n = Number(rate) * 100;
    return isFinite(n) ? String(Number(n.toFixed(4))) : '';
  },
  _parseTaxPct(raw){
    const s = String(raw ?? '').replace(/%/g, '').trim();
    if(s === '') return { error: 'Enter the default tax rate as a percentage — for example 8.81 for 8.81%. Enter 0 for no tax.' };
    const pct = Number(s);
    if(!isFinite(pct) || pct < 0) return { error: `"${raw}" isn't a valid tax rate. Enter a percentage such as 8.81.` };
    if(pct > 30) return { error: `${pct}% is too high to be a sales tax rate. Enter the percentage — for example 8.81 for 8.81%.` };
    return { pct: Number(pct.toFixed(4)), rate: Number((pct / 100).toFixed(6)) };
  },
  async saveSettings(){
    /* Tax is typed as a percentage and stored as the multiplier. */
    const taxParsed = adminPanel._parseTaxPct(document.getElementById('set-tax').value);
    if(taxParsed.error){ alert(taxParsed.error); return; }
    if(Math.abs(taxParsed.rate - ref.taxRateDefault()) > 1e-9){
      if(!confirm(`Set the default tax rate to ${taxParsed.pct}%?\n\nA $100.00 taxable order will be charged $${(100 * taxParsed.rate).toFixed(2)} in tax.`)) return;
    }
    const upserts = [
      { key:'shipping_default', value: Number(document.getElementById('set-ship').value||0) },
      { key:'tax_rate_default', value: taxParsed.rate },
      { key:'tax_label_default', value: document.getElementById('set-taxlbl').value },
      { key:'high_discount_alert_pct', value: Number(document.getElementById('set-disc').value||0) },
      { key:'reorder_due_days', value: Number(document.getElementById('set-reorder').value||0) },
      { key:'low_stock_threshold', value: Number(document.getElementById('set-stock').value||0) }
    ];
    for(const r of upserts){
      const q = await sb.from('settings').upsert({ key:r.key, value:r.value, updated_at:new Date().toISOString() });
      if(q.error){ ui.err(q.error); return; }
    }
    await ref.loadAll();
    ui.toast('Settings saved');
  }
};

/* ---------- ADMIN SQL RUNNER ----------
   In-CRM alternative to the Supabase Dashboard SQL editor. Calls the
   SECURITY DEFINER function public.admin_run_sql (see supabase/admin-
   sql-runner.sql). Server-side rejects non-admin callers; every run is
   audit-logged to public.sql_runner_log. */
const sqlRunner = {
  _destructiveRx: /\b(drop\s+(table|schema|function|trigger|policy|index|view|type|role|user)|truncate|delete\s+from|update\s+\w|alter\s+(table|schema|role|user))\b/i,

  async run(){
    const el   = document.getElementById('sql-runner-input');
    const out  = document.getElementById('sql-runner-results');
    const stat = document.getElementById('sql-runner-status');
    const sqlText = (el?.value || '').trim();
    if(!sqlText){ ui.toast('Type or paste some SQL first.'); return; }

    /* Extra confirmation for destructive statements. */
    if(sqlRunner._destructiveRx.test(sqlText)){
      const ok = confirm(
        '⚠ DESTRUCTIVE SQL detected (DROP / DELETE / UPDATE / TRUNCATE / ALTER).\n\n' +
        'There is NO undo. Are you certain you want to run this?\n\n' +
        'OK — run it\nCancel — go back'
      );
      if(!ok){ if(stat) stat.textContent = 'Cancelled.'; return; }
    }

    if(stat) stat.textContent = 'Running…';
    if(out)  out.innerHTML = '';
    const t0 = Date.now();

    try {
      const { data, error } = await sb.rpc('admin_run_sql', { sql_text: sqlText });
      const dt = Date.now() - t0;
      /* RPC error (network / auth / function not found). */
      if(error){
        if(stat) stat.textContent = `Failed in ${dt} ms.`;
        if(out) out.innerHTML = `<div class="alert err">❌ <b>SQL error:</b> ${esc(error.message || String(error))}</div>`;
        sqlRunner.renderHistory();
        return;
      }
      /* Function-level failure (bad SQL). Function returns ok:false + error
         instead of raising, so the audit log row commits. */
      if(data && data.ok === false){
        if(stat) stat.textContent = `Failed in ${dt} ms.`;
        if(out) out.innerHTML = `<div class="alert err">❌ <b>SQL error:</b> ${esc(data.error || 'Unknown error')}</div>`;
        sqlRunner.renderHistory();
        return;
      }
      if(stat) stat.textContent = `Done in ${dt} ms.`;
      /* data has shape { ok:true, kind:'rows'|'exec', rows|affected|row_count, message } */
      if(data && data.kind === 'rows'){
        const rows = data.rows || [];
        if(rows.length === 0){
          if(out) out.innerHTML = `<div class="alert info">✅ Query ran. 0 rows returned.</div>`;
        } else {
          const cols = Object.keys(rows[0]);
          const head = cols.map(c => `<th>${esc(c)}</th>`).join('');
          const body = rows.map(r =>
            '<tr>' + cols.map(c => `<td style="max-width:400px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r[c] === null ? '(null)' : (typeof r[c] === 'object' ? JSON.stringify(r[c]) : String(r[c])))}</td>`).join('') + '</tr>'
          ).join('');
          if(out) out.innerHTML =
            `<div class="alert ok" style="margin-bottom:8px">✅ ${data.row_count} row(s).</div>` +
            `<div class="table-wrap" style="max-height:400px;overflow:auto"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
        }
      } else if(data && data.kind === 'exec'){
        if(out) out.innerHTML = `<div class="alert ok">✅ ${esc(data.message || 'Executed successfully.')}</div>`;
      } else {
        if(out) out.innerHTML = `<div class="alert ok">✅ Done.</div><pre style="font-size:11px;overflow:auto">${esc(JSON.stringify(data, null, 2))}</pre>`;
      }
      sqlRunner.renderHistory();
    } catch(e){
      const dt = Date.now() - t0;
      if(stat) stat.textContent = `Failed in ${dt} ms.`;
      if(out) out.innerHTML = `<div class="alert err">❌ <b>Unexpected error:</b> ${esc(e.message || String(e))}</div>`;
    }
  },

  clear(){
    const el  = document.getElementById('sql-runner-input');
    const out = document.getElementById('sql-runner-results');
    const stat = document.getElementById('sql-runner-status');
    if(el) el.value = '';
    if(out) out.innerHTML = '';
    if(stat) stat.textContent = '';
  },

  async renderHistory(){
    const wrap = document.getElementById('sql-runner-history');
    if(!wrap) return;
    const { data, error } = await sb.from('sql_runner_log')
      .select('id, sql_text, ran_at, finished_at, ok, affected, row_count, error')
      .order('ran_at', { ascending: false })
      .limit(20);
    if(error){
      wrap.innerHTML = `<div class="muted">Could not load history: ${esc(error.message)}. Run the admin-sql-runner.sql migration once.</div>`;
      return;
    }
    if(!data || !data.length){
      wrap.innerHTML = '<div class="muted">No runs yet.</div>';
      return;
    }
    wrap.innerHTML = data.map(r => {
      const when = new Date(r.ran_at).toLocaleString();
      const dur  = r.finished_at ? `${new Date(r.finished_at).getTime() - new Date(r.ran_at).getTime()} ms` : '—';
      const preview = (r.sql_text || '').replace(/\s+/g, ' ').slice(0, 120);
      const status = r.ok === true
        ? `<span class="badge ok">ok${r.affected ? ` · ${r.affected} affected` : ''}${r.row_count != null ? ` · ${r.row_count} rows` : ''}</span>`
        : r.ok === false
          ? `<span class="badge err">error</span>`
          : `<span class="badge">…</span>`;
      const err = r.error ? `<div style="color:var(--danger,#c0392b);font-size:11px;margin-top:2px">${esc(r.error)}</div>` : '';
      return `<div style="padding:6px 0;border-bottom:1px solid var(--line)">
        <div>${status} <span class="muted">${esc(when)} · ${dur}</span></div>
        <div style="font-family:Monaco,Consolas,monospace;color:var(--text);margin-top:2px">${esc(preview)}${(r.sql_text||'').length > 120 ? '…' : ''}</div>
        ${err}
      </div>`;
    }).join('');
  }
};

/* ---------- SECURITY: MFA (TOTP + Passkey) ---------- */
const security = {
  /* List enrolled factors for current user. Returns { totp: [...], webauthn: [...] } shape varies by SDK version. */
  async listFactors(){
    const r = await sb.auth.mfa.listFactors();
    if(r.error) throw r.error;
    /* Explicitly gather every known factor slot rather than relying on
       r.data.all — if a Supabase-JS bump stops populating that combined
       field, enrolled passkeys/phone factors would silently disappear
       from the Security modal. Building the set slot-by-slot is durable. */
    const buckets = [
      r.data?.all || [],
      r.data?.totp || [],
      r.data?.phone || [],
      r.data?.webauthn || [],
    ];
    /* Dedupe by id in case r.data.all overlaps the per-type buckets. */
    const seen = new Set();
    const all = [];
    for(const b of buckets){
      for(const f of b){
        if(!f || !f.id || seen.has(f.id)) continue;
        seen.add(f.id);
        all.push(f);
      }
    }
    const verified = all.filter(f => f.status === 'verified');
    return {
      raw: r.data,
      totp: verified.filter(f => f.factor_type === 'totp'),
      webauthn: verified.filter(f => f.factor_type === 'webauthn'),
      all: verified,
      unverified: all.filter(f => f.status === 'unverified')
    };
  },

  async enrollTOTP(friendlyName){
    /* Clean up any unverified factors first (Supabase rejects duplicate enrollment) */
    const list = await security.listFactors();
    for(const f of list.unverified){
      if(f.factor_type === 'totp') await sb.auth.mfa.unenroll({ factorId: f.id });
    }
    const r = await sb.auth.mfa.enroll({
      factorType: 'totp',
      friendlyName: friendlyName || 'Authenticator app'
    });
    if(r.error) throw r.error;
    return r.data; /* { id, type:'totp', totp: { qr_code, secret, uri } } */
  },

  async verifyTOTP(factorId, code){
    const ch = await sb.auth.mfa.challenge({ factorId });
    if(ch.error) throw ch.error;
    const v = await sb.auth.mfa.verify({ factorId, challengeId: ch.data.id, code });
    if(v.error) throw v.error;
    return v.data;
  },

  async enrollPasskey(friendlyName){
    /* Best-effort: requires browser WebAuthn + Supabase WebAuthn factor support */
    try{
      const r = await sb.auth.mfa.enroll({
        factorType: 'webauthn',
        friendlyName: friendlyName || (navigator.platform || 'This device')
      });
      if(r.error) throw r.error;
      return r.data;
    } catch(e){
      throw new Error('Passkeys not yet supported on this Supabase project. Use TOTP instead. Details: ' + (e?.message||e));
    }
  },

  async unenroll(factorId){
    const r = await sb.auth.mfa.unenroll({ factorId });
    if(r.error) throw r.error;
  },

  /* Returns whether the current session needs an MFA challenge to escalate */
  async needsMFA(){
    const r = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if(r.error) return false;
    return r.data?.currentLevel === 'aal1' && r.data?.nextLevel === 'aal2';
  },

  /* Open the Security management modal */
  async openSettings(){
    let list;
    try { list = await security.listFactors(); }
    catch(e){ ui.err(e); return; }

    const totpRows = list.totp.map(f => `
      <div class="list-item">
        <div class="grow"><div class="title">${esc(f.friendly_name||'Authenticator app')}</div>
          <div class="meta">TOTP · added ${new Date(f.created_at).toLocaleDateString()}</div></div>
        <button class="icon-btn danger" onclick="security._remove('${f.id}')">Remove</button>
      </div>`).join('');
    const pkRows = list.webauthn.map(f => `
      <div class="list-item">
        <div class="grow"><div class="title">${esc(f.friendly_name||'Passkey')}</div>
          <div class="meta">Passkey · added ${new Date(f.created_at).toLocaleDateString()}</div></div>
        <button class="icon-btn danger" onclick="security._remove('${f.id}')">Remove</button>
      </div>`).join('');

    ui.modal(`
      <h3>Security</h3>
      <p class="muted" style="margin:0 0 12px;font-size:13px">Add a second sign-in factor to protect your account. If you lose access, your admin can disable factors from the Supabase dashboard.</p>

      <div class="card" style="background:var(--panel-2)">
        <h2>🔑 Authenticator app (TOTP)</h2>
        <p class="muted" style="font-size:12px;margin:0 0 8px">Recommended. Use Google Authenticator, Authy, 1Password, or any TOTP app.</p>
        ${totpRows || '<div class="muted">Not enabled.</div>'}
        <button class="icon-btn primary" style="margin-top:8px" onclick="security._enrollTOTPFlow()">+ Add authenticator</button>
      </div>

      <div class="card" style="background:var(--panel-2);margin-top:10px">
        <h2>👆 Passkey (Face ID / Touch ID / Windows Hello)</h2>
        <p class="muted" style="font-size:12px;margin:0 0 8px">Sign in with biometrics on this device. Phishing-immune.</p>
        ${pkRows || '<div class="muted">No passkeys enrolled.</div>'}
        <button class="icon-btn primary" style="margin-top:8px" onclick="security._enrollPasskeyFlow()">+ Add passkey</button>
      </div>

      <div class="card" style="background:var(--panel-2);margin-top:10px">
        <h2>🔑 Password</h2>
        <p class="muted" style="font-size:12px;margin:0 0 8px">Update the password you use to sign in. Requires your current password.</p>
        <button class="icon-btn primary" onclick="security._changePasswordFlow()">Change password</button>
      </div>

      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn" onclick="ui.closeModal()">Done</button>
      </div>
    `);
  },

  async _enrollTOTPFlow(){
    let data;
    try { data = await security.enrollTOTP(); }
    catch(e){ ui.err(e); return; }
    ui.modal(`
      <h3>Set up authenticator</h3>
      <ol class="muted" style="font-size:13px;padding-left:18px;margin:0 0 12px">
        <li>Open your authenticator app (Google Authenticator / Authy / 1Password / etc.)</li>
        <li>Tap "+" and scan this QR code (or paste the secret if you can't scan)</li>
        <li>Enter the 6-digit code from the app to confirm</li>
      </ol>
      <div style="background:white;border-radius:8px;padding:8px;text-align:center;margin-bottom:8px">
        <img src="${data.totp.qr_code}" style="width:200px;height:200px"/>
      </div>
      <div class="muted" style="font-size:11px;text-align:center;margin-bottom:10px;word-break:break-all">
        Secret: <code style="font-family:monospace">${esc(data.totp.secret)}</code>
      </div>
      <div><label>6-digit code from app</label><input id="mfa-code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" autofocus/></div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="security._confirmTOTP('${data.id}')">Verify & enable</button>
        <button class="icon-btn ghost" onclick="security.openSettings()">Cancel</button>
      </div>
    `);
  },

  async _confirmTOTP(factorId){
    const code = (document.getElementById('mfa-code').value||'').trim();
    if(!/^\d{6}$/.test(code)){ ui.toast('Enter the 6-digit code'); return; }
    try { await security.verifyTOTP(factorId, code); }
    catch(e){ ui.err(e); return; }
    ui.toast('Two-factor authentication enabled');
    security.openSettings();
  },

  async _enrollPasskeyFlow(){
    try { await security.enrollPasskey(); }
    catch(e){ ui.err(e); return; }
    ui.toast('Passkey added');
    security.openSettings();
  },

  async _changePasswordFlow(){
    /* Always require a second factor for password change. Prefer TOTP (in-app, instant);
       fall back to email verification code via Supabase's reauthenticate() flow. */
    let factors;
    try { factors = await security.listFactors(); }
    catch(e){ ui.err(e); return; }
    const totp = factors.totp[0] || null;
    const hasTotp = !!totp;

    const factorSection = hasTotp ? `
      <div style="margin-bottom:10px">
        <label>Authenticator code <span class="muted" style="font-size:11px">(6 digits from your app)</span></label>
        <input id="pw-totp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000"/>
      </div>` : `
      <div class="alert" style="font-size:12px;margin-bottom:10px;background:#e5f0fa;border-color:#a8cdec;color:#0c4a7a">
        💡 You don't have an authenticator app set up. We'll email a one-time code to ${esc(cache.me.email)} instead. (Set up an authenticator from the Security panel for faster sign-ins.)
      </div>
      <div style="margin-bottom:10px">
        <label>Email verification code</label>
        <div class="row" style="gap:8px">
          <input id="pw-email-code" inputmode="numeric" maxlength="6" placeholder="6-digit code" style="flex:1"/>
          <button type="button" class="icon-btn" onclick="security._sendPasswordEmailCode()">Send code</button>
        </div>
        <div class="muted" id="pw-code-status" style="font-size:11px;margin-top:4px">Click "Send code" to email a verification code.</div>
      </div>`;

    ui.modal(`
      <h3>Change password</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">Two-factor verification is required for password changes — protects you from being locked out if your password is leaked.</p>
      <div style="margin-bottom:10px"><label>Current password</label><input id="pw-current" type="password" autocomplete="current-password" autofocus/></div>
      ${factorSection}
      <div style="margin-bottom:10px"><label>New password <span class="muted" style="font-size:11px">(10+ characters)</span></label><input id="pw-new" type="password" autocomplete="new-password"/></div>
      <div style="margin-bottom:10px"><label>Confirm new password</label><input id="pw-confirm" type="password" autocomplete="new-password"/></div>
      <div id="pw-err" class="alert err hide" style="margin-bottom:8px"></div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="icon-btn primary" onclick="security._submitPasswordChange(${hasTotp ? `'${totp.id}'` : 'null'})">Change password</button>
        <button class="icon-btn ghost" onclick="security.openSettings()">Cancel</button>
      </div>
    `);
  },
  async _sendPasswordEmailCode(){
    const statusEl = document.getElementById('pw-code-status');
    if(!statusEl) return;
    statusEl.textContent = 'Sending…';
    const r = await sb.auth.reauthenticate();
    if(r.error){
      statusEl.innerHTML = '<span style="color:#971c1c">⚠ ' + esc(r.error.message) + '</span>';
      return;
    }
    statusEl.innerHTML = '✓ Code sent to <b>' + esc(cache.me.email) + '</b>. Check inbox (and spam). Code expires in ~10 min.';
  },
  async _submitPasswordChange(totpFactorId){
    const errEl = document.getElementById('pw-err');
    const show = msg => { errEl.textContent = msg; errEl.classList.remove('hide'); };

    const cur = document.getElementById('pw-current').value;
    const newPw = document.getElementById('pw-new').value;
    const confirmPw = document.getElementById('pw-confirm').value;
    const useTotp = !!totpFactorId;
    const totpCode = useTotp ? (document.getElementById('pw-totp')?.value||'').trim() : '';
    const emailNonce = !useTotp ? (document.getElementById('pw-email-code')?.value||'').trim() : '';

    if(!cur || !newPw || !confirmPw){ show('All required fields must be filled.'); return; }
    if(useTotp && !/^\d{6}$/.test(totpCode)){ show('Enter the 6-digit authenticator code.'); return; }
    if(!useTotp && !/^\d{6}$/.test(emailNonce)){ show('Enter the 6-digit code from your email (click "Send code" if you haven\'t).'); return; }
    if(newPw !== confirmPw){ show('New password and confirmation do not match.'); return; }
    const strength = auth.passwordStrength(newPw);
    if(!strength.ok){ show(strength.msg); return; }
    if(newPw === cur){ show('New password must be different from the current one.'); return; }

    /* Step 1: re-authenticate with current password */
    const reauth = await sb.auth.signInWithPassword({ email: cache.me.email, password: cur });
    if(reauth.error){ show('Current password is incorrect.'); return; }

    /* Step 2: verify second factor */
    if(useTotp){
      try { await security.verifyTOTP(totpFactorId, totpCode); }
      catch(e){ show('Invalid authenticator code. Try again.'); return; }
    }

    /* Step 3: update password. For email path, include the nonce (Supabase verifies it server-side). */
    const updateOpts = { password: newPw };
    if(!useTotp) updateOpts.nonce = emailNonce;
    const r = await sb.auth.updateUser(updateOpts);
    if(r.error){
      const msg = /nonce|expired|invalid/i.test(r.error.message)
        ? 'Email verification code is wrong or expired. Click "Send code" to get a new one.'
        : r.error.message;
      show(msg); return;
    }
    ui.toast('Password changed.');
    security.openSettings();
  },
  async _remove(factorId){
    if(!confirm('Remove this factor? You\'ll be able to sign in without it. (You can re-add later.)')) return;
    try { await security.unenroll(factorId); }
    catch(e){ ui.err(e); return; }
    ui.toast('Removed');
    security.openSettings();
  },

  /* Called from auth.login after successful password auth */
  async challengeForMFA(){
    const factors = await security.listFactors();
    const factor = factors.totp[0] || factors.webauthn[0];
    if(!factor) return { ok:false, error:'MFA required but no factor enrolled. Contact admin.' };
    if(factor.factor_type === 'webauthn'){
      try {
        const ch = await sb.auth.mfa.challenge({ factorId: factor.id });
        if(ch.error) throw ch.error;
        const v = await sb.auth.mfa.verify({ factorId: factor.id, challengeId: ch.data.id });
        if(v.error) throw v.error;
        return { ok:true };
      } catch(e){ return { ok:false, error: e?.message||'Passkey failed' }; }
    }
    /* TOTP — prompt for code */
    const code = prompt('Enter the 6-digit code from your authenticator app:');
    if(!code) return { ok:false, error:'MFA cancelled' };
    try { await security.verifyTOTP(factor.id, code); return { ok:true }; }
    catch(e){ return { ok:false, error: e?.message||'Invalid code' }; }
  }
};

/* ---------- ABSOLUTE SESSION TIMEOUT ----------
   Admins get a 30-day session cap (real business tool — being kicked
   every 12 hours is friction with no security benefit for the owner).
   Reps still get 12 hours since they may share devices or work remote. */
const absoluteTimeout = {
  MAX_MS_REP: 24 * 60 * 60 * 1000,        /* 24 hours — covers a full sales day
                                             end-to-end so reps don't get kicked
                                             mid-visit. Was 12h. */
  MAX_MS_ADMIN: 30 * 24 * 60 * 60 * 1000, /* 30 days */
  KEY: 'reflectco.session_started_at',
  _interval: null,
  _cap(){
    return (cache.me?.role === 'admin') ? absoluteTimeout.MAX_MS_ADMIN : absoluteTimeout.MAX_MS_REP;
  },
  start(){
    if(absoluteTimeout._interval) return;
    let started = parseInt(localStorage.getItem(absoluteTimeout.KEY) || '0', 10);
    if(!started){
      started = Date.now();
      localStorage.setItem(absoluteTimeout.KEY, String(started));
    }
    absoluteTimeout._interval = setInterval(()=>{
      if(Date.now() - started > absoluteTimeout._cap()){
        clearInterval(absoluteTimeout._interval); absoluteTimeout._interval = null;
        localStorage.removeItem(absoluteTimeout.KEY);
        const days = cache.me?.role === 'admin' ? '30 days' : '24 hours';
        auth.logoutWithNotice(`Your session reached the ${days} maximum, so you were signed out for security.`);
      }
    }, 60_000);
  },
  reset(){
    localStorage.setItem(absoluteTimeout.KEY, String(Date.now()));
  },
  clear(){
    localStorage.removeItem(absoluteTimeout.KEY);
    if(absoluteTimeout._interval){ clearInterval(absoluteTimeout._interval); absoluteTimeout._interval = null; }
  }
};

/* ---------- IDLE AUTO-LOGOUT ----------
   Reps still get a short 30-minute idle timeout because they may share
   a device, work in the field, or leave a laptop open at a customer
   site. Admin gets a 12-hour idle timeout — long enough to survive a
   full business day without re-signing in, short enough to protect an
   unattended machine overnight. The absolute-session cap (30 days for
   admin, 24 h for rep) still applies on top of this. */
const idleLogout = {
  TIMEOUT_MS_REP:   30 * 60 * 1000,      /* 30 minutes */
  TIMEOUT_MS_ADMIN: 12 * 60 * 60 * 1000, /* 12 hours */
  WARN_MS:           2 * 60 * 1000,
  _idleTimer:null, _warnTimer:null, _started:false,
  _timeout(){
    return (typeof auth !== 'undefined' && auth.isAdmin && auth.isAdmin())
      ? idleLogout.TIMEOUT_MS_ADMIN
      : idleLogout.TIMEOUT_MS_REP;
  },
  start(){
    if(idleLogout._started) return;
    idleLogout._started = true;
    ['mousedown','mousemove','keypress','scroll','touchstart','click'].forEach(evt=>{
      document.addEventListener(evt, idleLogout.reset, { passive:true, capture:true });
    });
    idleLogout.reset();
  },
  reset(){
    clearTimeout(idleLogout._idleTimer); clearTimeout(idleLogout._warnTimer);
    const t = idleLogout._timeout();
    idleLogout._warnTimer = setTimeout(idleLogout._warn, t - idleLogout.WARN_MS);
    idleLogout._idleTimer = setTimeout(idleLogout._sign_out, t);
  },
  _warn(){
    ui.toast('Signing you out in 2 minutes due to inactivity. Tap anywhere to stay signed in.');
  },
  _sign_out(){
    /* Sign out FIRST, then explain on the sign-in screen. The old alert()
       kept the signed-in screen open until someone clicked OK. */
    auth.logoutWithNotice('You were signed out due to inactivity.');
  }
};

/* ---------- PRODUCTS ADMIN (pricing, stock, active) ---------- */
const productsAdmin = {
  async render(){
    const wrap = document.getElementById('products-list'); if(!wrap) return;
    /* Read fresh from DB rather than trusting a stale cache.
       Filter out soft-deleted AND archived rows — those show in the
       Trash / Archive section below. Fall back gracefully when the
       trash-system migration isn't run yet. */
    let { data, error } = await sb.from('products').select('*').is('deleted_at', null).is('archived_at', null).order('name');
    if(error && /archived_at/i.test(error.message||'')){
      ({ data, error } = await sb.from('products').select('*').is('deleted_at', null).order('name'));
    }
    if(error && /deleted_at/i.test(error.message||'')){
      ({ data, error } = await sb.from('products').select('*').order('name'));
    }
    if(error){ wrap.innerHTML = `<div class="alert err">${esc(error.message)}</div>`; return; }
    cache.products = data || [];
    if(!cache.products.length){
      wrap.innerHTML = '<div class="muted">No products yet. Click "+ Add product".</div>';
      return;
    }
    /* Stock is authoritative in Shopify when the integration is live —
       lock the local field and route the admin to Shopify. Everything else
       stays inline-editable. Clicking the SKU opens the full modal. */
    const shopLive = (typeof shopify !== 'undefined' && shopify.mode && shopify.mode() === 'live');
    wrap.innerHTML = `<table>
      <tr><th>SKU</th><th>Name</th><th>Price ($)</th><th>Stock${shopLive?' <span class="muted" style="font-weight:400">(Shopify)</span>':''}</th><th>Active</th><th></th></tr>
      ${cache.products.map(p=>{
        const skuAttr = esc(p.sku).replace(/'/g,'&#39;');
        const stockCell = shopLive
          ? `<span class="muted" title="Stock is managed in Shopify — edits here are ignored" style="cursor:not-allowed">${p.stock}</span>`
          : `<input type="number" step="1" min="0" value="${p.stock}" style="width:90px"
                onchange="productsAdmin.setField('${skuAttr}','stock',this.value,this)"
                onkeydown="if(event.key==='Enter'){event.preventDefault();this.blur()}"/>`;
        return `<tr data-sku="${esc(p.sku)}">
          <td class="nowrap"><a href="#" onclick="event.preventDefault();productsAdmin.openEdit('${skuAttr}')" style="color:var(--brand);text-decoration:underline;font-weight:600" title="Open full editor">${esc(p.sku)}</a></td>
          <td>${esc(p.name)}</td>
          <td><input type="number" step="0.01" min="0" value="${p.price}" style="width:100px"
                onchange="productsAdmin.setField('${skuAttr}','price',this.value,this)"
                onkeydown="if(event.key==='Enter'){event.preventDefault();this.blur()}"/></td>
          <td>${stockCell}</td>
          <td><label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
                <input type="checkbox" ${p.active?'checked':''} style="width:auto"
                  onchange="productsAdmin.setField('${skuAttr}','active',this.checked,this)"/>
                <span class="muted" style="font-size:12px">${p.active?'yes':'no'}</span>
              </label></td>
          <td class="nowrap">
            <button class="icon-btn" onclick="productsAdmin.openEdit('${skuAttr}')">Edit</button>
            <button class="icon-btn danger" onclick="productsAdmin.remove('${skuAttr}')">Delete</button>
          </td>
        </tr>`;
      }).join('')}
    </table>
    <p class="muted" style="font-size:12px;margin-top:8px">💡 Click the <b>SKU</b> or the <b>Edit</b> button for the full popup. Quick tweaks: click any Price ${shopLive?'':'/ Stock '}cell and type, then Enter.${shopLive?' <br>📦 Stock is read-only here — Shopify is the source of truth. Change stock in Shopify admin and the webhook updates this table. <br>💲 Price can be corrected here to match Shopify; the next Shopify sync or product update will overwrite it with the Shopify price.':''}</p>`;
    /* Render the trash panel too */
    await productsAdmin.renderTrash();
  },

  /* Two-tier trash UI:
       Tier 1 (Trash bin, visible): deleted_at set, archived_at is null
                                    — 45 days, restorable
       Tier 2 (Archive, hidden by default): archived_at set
                                    — 45 more days on Supabase, still restorable
     Runs the SQL lifecycle first so expired rows move on / get purged. */
  async renderTrash(){
    const wrap = document.getElementById('products-trash'); if(!wrap) return;

    /* Ask the DB to advance the lifecycle: expired trash → archive,
       expired archive → purged. Silent no-op if migration isn't run. */
    let lifecycleErr = null;
    try {
      const r = await sb.rpc('run_products_lifecycle');
      if(r.error) lifecycleErr = r.error;
    } catch(e){ lifecycleErr = e; }

    /* Pull every non-live row in one go, then split client-side. */
    const { data, error } = await sb.from('products')
      .select('*')
      .not('deleted_at', 'is', null)
      .order('deleted_at', {ascending: false});
    if(error){
      if(/deleted_at|archived_at/i.test(error.message||'')){
        wrap.innerHTML = '<div class="muted" style="font-size:12px">Run <code>supabase/trash-system.sql</code> in Supabase → SQL Editor to enable the trash + archive system.</div>';
        return;
      }
      wrap.innerHTML = `<div class="alert err">${esc(error.message)}</div>`;
      return;
    }
    const all = data || [];
    const TRASH_DAYS = 45, ARCHIVE_DAYS = 45;
    const trash   = all.filter(p => !p.archived_at);
    const archive = all.filter(p =>  p.archived_at);

    const rowHtml = (p, opts) => {
      const skuAttr = esc(p.sku).replace(/'/g,'&#39;');
      const stampDate = new Date(opts.from);
      const daysLeft = Math.max(0, opts.window - Math.floor((Date.now() - stampDate.getTime())/86400000));
      const urgent = daysLeft <= 7;
      return `<tr>
        <td class="nowrap"><b>${esc(p.sku)}</b></td>
        <td>${esc(p.name)}</td>
        <td class="muted" style="font-size:12px">${stampDate.toLocaleDateString()}</td>
        <td><span class="badge ${urgent?'err':''}">${daysLeft} day${daysLeft===1?'':'s'}</span></td>
        <td class="nowrap">
          <button class="icon-btn" onclick="productsAdmin.restore('${skuAttr}')">Restore</button>
          <button class="icon-btn danger" onclick="productsAdmin.purgeNow('${skuAttr}')">Delete now</button>
        </td>
      </tr>`;
    };

    /* --- Trash bin --- */
    let html = '';
    if(!trash.length){
      html += '<div class="muted" style="font-size:13px">Trash is empty. Deleted products stay here for 45 days, then move to the hidden archive for another 45 days before being purged permanently.</div>';
    } else {
      html += `<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:6px">
        <span class="muted" style="font-size:12px">${trash.length} item${trash.length===1?'':'s'} in the bin — visible until they age out (45 days) or you empty the bin.</span>
        <button class="icon-btn danger" onclick="productsAdmin.emptyTrash()">Empty bin</button>
      </div>
      <table>
        <tr><th>SKU</th><th>Name</th><th>Deleted</th><th>Moves to archive in</th><th></th></tr>
        ${trash.map(p => rowHtml(p, {from: p.deleted_at, window: TRASH_DAYS})).join('')}
      </table>`;
    }

    /* --- Archive (hidden by default) --- */
    if(archive.length){
      html += `<details style="margin-top:14px">
        <summary style="cursor:pointer;font-size:13px;font-weight:600;color:var(--muted)">📦 Archive — ${archive.length} item${archive.length===1?'':'s'} kept on Supabase, invisible to reps (click to view)</summary>
        <div style="margin-top:8px">
          <p class="muted" style="font-size:12px;margin:0 0 8px">These items left the visible bin (aged out or you clicked Empty bin). They stay on the Supabase database for 45 days in case you need them back, then are purged permanently.</p>
          <table>
            <tr><th>SKU</th><th>Name</th><th>Archived</th><th>Purges in</th><th></th></tr>
            ${archive.map(p => rowHtml(p, {from: p.archived_at, window: ARCHIVE_DAYS})).join('')}
          </table>
        </div>
      </details>`;
    }

    if(lifecycleErr && !/does not exist|not found|schema cache/i.test(lifecycleErr.message||'')){
      html += `<div class="alert err" style="margin-top:10px">Lifecycle RPC error: ${esc(lifecycleErr.message||'unknown')}</div>`;
    }

    wrap.innerHTML = html;
  },

  async emptyTrash(){
    if(!confirm('Empty the trash bin now?\n\nEvery item currently in the bin moves to the hidden archive. Reps still cannot see them. You have 45 more days to restore from the archive before they are permanently purged.')) return;
    let { data, error } = await sb.rpc('empty_products_trash');
    if(error && /does not exist|not found|schema cache/i.test(error.message||'')){
      const upd = await sb.from('products').update({ archived_at: new Date().toISOString() }).is('archived_at', null).not('deleted_at', 'is', null);
      error = upd.error;
      data = upd.count;
    }
    if(error){ ui.err(error); return; }
    ui.toast(`Bin emptied${typeof data === 'number' ? ` (${data} moved to archive)` : ''}`);
    await productsAdmin.render();
  },

  /* Inline field save. Validates client-side, then persists. Visual feedback on the cell. */
  async setField(sku, field, rawValue, inputEl){
    let value = rawValue;
    if(field === 'price'){
      /* Admins can always correct a price here, including when Shopify is
         live — e.g. to match what Shopify shows when a sync did not carry
         it over. The next pull_products / products/update webhook will
         overwrite it with Shopify's price. */
      value = Number(rawValue);
      if(!isFinite(value) || value < 0){ ui.toast('Price must be ≥ 0.'); productsAdmin.render(); return; }
    } else if(field === 'stock'){
      if(typeof shopify !== 'undefined' && shopify.mode && shopify.mode() === 'live'){
        ui.toast('Stock is managed in Shopify. Update it there — the webhook syncs it back automatically.');
        productsAdmin.render();
        return;
      }
      value = parseInt(rawValue, 10);
      if(!Number.isFinite(value) || value < 0){ ui.toast('Stock must be a whole number ≥ 0.'); productsAdmin.render(); return; }
    } else if(field === 'active'){
      value = !!rawValue;
    }
    const orig = inputEl?.style.background;
    if(inputEl) inputEl.style.background = 'rgba(250,200,80,0.15)';
    const r = await sb.from('products').update({ [field]: value }).eq('sku', sku).select();
    if(r.error){
      if(inputEl){ inputEl.style.background = 'rgba(220,80,80,0.25)'; setTimeout(()=>inputEl.style.background = orig||'', 2500); }
      ui.err(r.error);
      return;
    }
    if(!r.data || r.data.length === 0){
      if(inputEl){ inputEl.style.background = 'rgba(220,80,80,0.25)'; setTimeout(()=>inputEl.style.background = orig||'', 2500); }
      ui.toast('Save did not go through — check your admin role.');
      return;
    }
    if(inputEl){
      inputEl.style.background = 'rgba(80,200,120,0.20)';
      setTimeout(()=>inputEl.style.background = orig||'', 900);
    }
    const shopLivePrice = field === 'price' && typeof shopify !== 'undefined' && shopify.mode && shopify.mode() === 'live';
    ui.toast(`${field==='price'?'Price':field==='stock'?'Stock':'Active'} updated for ${sku}${shopLivePrice?' — the next Shopify sync will overwrite it with Shopify\u2019s price':''}`);
    /* Refresh cache so the order picker sees new values */
    cache.products = cache.products.map(p => p.sku === sku ? { ...p, [field]: value } : p);
    await ref.loadAll();
  },

  openNew(){ productsAdmin.openModal(null); },
  openEdit(sku){ productsAdmin.openModal(sku); },
  openModal(sku){
    const p = sku ? cache.products.find(x=>x.sku===sku) : null;
    const isNew = !p;
    const cur = p || { sku:'', name:'', price:0, stock:0, active:true };
    const shopLive = (typeof shopify !== 'undefined' && shopify.mode && shopify.mode() === 'live');
    /* When Shopify is live, stock is managed there — lock the field so
       an accidental change here doesn't get overwritten by the next
       inventory_levels/update webhook. */
    const stockLocked = shopLive && !isNew;
    ui.modal(`
      <h3>${isNew ? 'Add product' : 'Edit '+esc(cur.sku)}</h3>
      <p class="muted" style="font-size:13px;margin:0 0 12px">${isNew ? 'SKU is permanent. Use uppercase with dashes, e.g. <b>APPOSE-LIPTX-C24</b>.' : 'Edit any field, then Save. SKU cannot be changed.'}</p>
      <div id="pr-err" class="alert err hide" style="margin-bottom:10px"></div>
      <div class="grid-2">
        <div><label>SKU ${isNew?'<span style="color:var(--brand)">*</span>':''}</label>
          <input id="pr-sku" value="${esc(cur.sku)}" ${isNew?'':'disabled style="opacity:0.6"'} autocapitalize="characters" placeholder="APPOSE-LIPTX-C24"/></div>
        <div><label>Name <span style="color:var(--brand)">*</span></label>
          <input id="pr-name" value="${esc(cur.name)}" placeholder="Appose Lip TX — Case of 24"/></div>
        <div><label>Wholesale price ($)</label>
          <input id="pr-price" type="number" step="0.01" min="0" value="${cur.price}"/></div>
        <div><label>Stock (units)${stockLocked?' <span class="muted" style="font-weight:400">— managed in Shopify</span>':''}</label>
          <input id="pr-stock" type="number" step="1" min="0" value="${cur.stock}" ${stockLocked?'disabled style="opacity:0.6" title="Change stock in Shopify — the webhook syncs it here"':''}/></div>
        <div style="grid-column:1/-1">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input id="pr-active" type="checkbox" ${cur.active?'checked':''} style="width:auto"/>
            <span>Active — appears in rep order picker</span>
          </label>
        </div>
      </div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button id="pr-save-btn" class="icon-btn primary" onclick="productsAdmin.save('${esc(cur.sku).replace(/'/g,'&#39;')}', ${isNew})">Save</button>
        <button class="icon-btn ghost" onclick="ui.closeModal()">Cancel</button>
      </div>
    `);
    setTimeout(()=>document.getElementById(isNew?'pr-sku':'pr-name')?.focus(), 50);
  },
  async save(oldSku, isNew){
    const errEl = document.getElementById('pr-err');
    const showErr = m => { errEl.textContent = m; errEl.classList.remove('hide'); };
    const btn = document.getElementById('pr-save-btn');
    const setBusy = on => { if(btn){ btn.disabled = on; btn.textContent = on ? 'Saving…' : 'Save'; } };
    errEl?.classList.add('hide');

    const sku = (document.getElementById('pr-sku').value||'').trim().toUpperCase();
    const name = (document.getElementById('pr-name').value||'').trim();
    const price = Number(document.getElementById('pr-price').value||0);
    const stock = parseInt(document.getElementById('pr-stock').value||0, 10);
    const active = document.getElementById('pr-active').checked;
    if(!sku){ showErr('SKU is required.'); return; }
    if(!name){ showErr('Name is required.'); return; }
    if(price < 0 || !isFinite(price)){ showErr('Price must be a non-negative number.'); return; }
    if(stock < 0 || !Number.isFinite(stock)){ showErr('Stock must be a non-negative whole number.'); return; }

    let q;
    setBusy(true);
    const shopLive = (typeof shopify !== 'undefined' && shopify.mode && shopify.mode() === 'live');
    if(isNew){
      q = await sb.from('products').insert({sku, name, price, stock, active}).select().single();
    } else {
      /* Drop stock from the update when Shopify is live — Shopify is authoritative,
         and the CRM stock value would be overwritten by the next webhook anyway. */
      const patch = shopLive ? {name, price, active} : {name, price, stock, active};
      q = await sb.from('products').update(patch).eq('sku', oldSku).select().single();
    }
    setBusy(false);
    if(q.error){ showErr(q.error.message || 'Save failed.'); return; }
    ui.closeModal();
    ui.toast(isNew?'Product added':'Product saved');
    await productsAdmin.render();
    await ref.loadAll();
  },
  async remove(sku){
    if(!confirm(`Move ${sku} to trash?\n\nReps will no longer see it in the order picker. It stays in the trash for 45 days — you can restore any time in Admin → Products & pricing → Trash. After 45 days it is permanently deleted.`)) return;
    /* Soft delete via RPC. Falls back to a plain update if the RPC isn't
       deployed yet (before supabase/products-trash.sql has been run). */
    let { error } = await sb.rpc('soft_delete_product', { p_sku: sku });
    if(error && /does not exist|not found|schema cache/i.test(error.message||'')){
      const upd = await sb.from('products').update({ deleted_at: new Date().toISOString(), active: false }).eq('sku', sku);
      error = upd.error;
    }
    if(error){ ui.err(error); return; }
    ui.toast(`${sku} moved to trash — 45 days to restore`);
    await productsAdmin.render();
    await ref.loadAll();
  },

  async restore(sku){
    let { error } = await sb.rpc('restore_product', { p_sku: sku });
    if(error && /does not exist|not found|schema cache/i.test(error.message||'')){
      const upd = await sb.from('products').update({ deleted_at: null }).eq('sku', sku);
      error = upd.error;
    }
    if(error){ ui.err(error); return; }
    ui.toast(`${sku} restored`);
    await productsAdmin.render();
    await ref.loadAll();
  },

  async purgeNow(sku){
    if(!confirm(`Permanently delete ${sku}?\n\nThis cannot be undone. Historical orders keep the SKU reference but this product row will be gone.`)) return;
    let { error } = await sb.rpc('purge_product', { p_sku: sku });
    if(error && /does not exist|not found|schema cache/i.test(error.message||'')){
      const del = await sb.from('products').delete().eq('sku', sku);
      error = del.error;
    }
    if(error){ ui.err(error); return; }
    ui.toast(`${sku} permanently deleted`);
    await productsAdmin.render();
    await ref.loadAll();
  }
};

/* ---------- AUDIT LOG (admin view) ---------- */
const auditLog = {
  async render(){
    const wrap = document.getElementById('audit-list'); if(!wrap) return;
    const tableFilter = document.getElementById('audit-table-filter')?.value || '';
    const actionFilter = document.getElementById('audit-action-filter')?.value || '';
    let q = sb.from('audit_log').select('*').order('at',{ascending:false}).limit(100);
    if(tableFilter) q = q.eq('table_name', tableFilter);
    if(actionFilter) q = q.eq('action', actionFilter);
    const { data, error } = await q;
    if(error){ wrap.innerHTML = '<div class="muted">'+esc(error.message)+'</div>'; return; }
    const rows = data || [];
    if(!rows.length){ wrap.innerHTML = '<div class="muted">No audit entries match.</div>'; return; }
    wrap.innerHTML = `<table>
      <tr><th>When</th><th>Who</th><th>Action</th><th>Table</th><th>Record</th></tr>
      ${rows.map(r=>{
        const when = new Date(r.at).toLocaleString();
        const who = `${esc(r.user_email||'(system)')}${r.rep_id?' · '+esc(r.rep_id):''}`;
        const recId = r.record_id ? r.record_id.slice(0,8) : '';
        const actionBadge = {insert:'ok', update:'info', delete:'err'}[r.action] || '';
        return `<tr>
          <td class="nowrap">${esc(when)}</td>
          <td>${who}</td>
          <td><span class="badge ${actionBadge}">${esc(r.action)}</span></td>
          <td>${esc(r.table_name)}</td>
          <td class="nowrap">${esc(recId)}</td>
        </tr>`;
      }).join('')}
    </table>`;
  }
};

/* ---------- CSV EXPORT WATERMARK ---------- */
function csvWatermark(filterDesc){
  const me = cache.me || {};
  return [
    ['The Reflect Co — CRM Export'],
    ['Exported by', me.name || me.email || ''],
    ['Rep ID', me.rep_id || ''],
    ['Role', me.role || ''],
    ['Exported at', new Date().toISOString()],
    ['Filter', filterDesc || ''],
    ['', '', 'Confidential — for the named exporter only. Do not redistribute.'],
    ['']
  ];
}

/* ---------- BOOT ---------- */
async function boot(){
  /* If a password-recovery flow is active, the dashboard must stay hidden
     until the password is set (see auth.applyRecoveryFlow). Reload will
     re-run boot() after the reset. */
  if(auth._recoveryPending){
    document.getElementById('auth').classList.add('hide');
    document.getElementById('app').classList.add('hide');
    return;
  }
  /* Re-entry guard: onAuthStateChange (INITIAL_SESSION / SIGNED_IN) may
     also trigger boot. Running twice is functionally fine but wastes a
     profile fetch — the flag lets both callers race safely to a single
     execution. Cleared automatically once boot finishes so a subsequent
     sign-in (e.g., after sign-out) can still trigger it. */
  if(boot._running) return;
  boot._running = true;
  try {
    /* If the URL still carries an access_token hash but Supabase-JS hasn't
       parsed it into a session yet, wait a beat for the parse to complete
       before deciding there's no session. Otherwise the fresh magic-link
       redirect flashes the sign-in screen and the user thinks the link failed. */
    let session = (await sb.auth.getSession()).data.session;
    if(!session && /access_token=|refresh_token=/.test(location.hash)){
      for(let i=0; i<10 && !session; i++){
        await new Promise(r => setTimeout(r, 100));
        session = (await sb.auth.getSession()).data.session;
      }
    }
    if(!session){
      document.getElementById('auth').classList.remove('hide');
      document.getElementById('app').classList.add('hide');
      /* Say why the last session ended (idle / max-length sign-out). */
      try {
        const notice = sessionStorage.getItem('reflectco.signout_notice');
        if(notice){
          sessionStorage.removeItem('reflectco.signout_notice');
          const ne = document.getElementById('auth-err');
          if(ne){ ne.textContent = notice; ne.classList.remove('hide'); }
        }
      } catch(_){}
      return;
    }
  /* If the session token was issued after the stale localStorage timestamp
     (which can happen when the user closes/reopens the browser and the
     supabase session refresh brings them back in), reset the absolute
     timeout clock so we don't insta-log them out. */
  try {
    const started = parseInt(localStorage.getItem(absoluteTimeout.KEY) || '0', 10);
    const sessionIssuedMs = (session.expires_at ? (session.expires_at - (session.expires_in || 3600)) * 1000 : Date.now());
    if(!started || sessionIssuedMs > started){
      absoluteTimeout.reset();
    }
  } catch(_){}
  try{
    await profiles.loadMe(session.user.id);
    if(cache.me?.disabled){
      await sb.auth.signOut();
      alert('Your access has been disabled. Contact your administrator.');
      location.reload();
      return;
    }
    await Promise.all([ref.loadAll(), profiles.loadReps()]);
  } catch(e){
    /* Don't hide the auth screen on boot failure — leaving the app half-loaded
       is worse than showing the sign-in page with an error. Rep can retry. */
    ui.err(e);
    document.getElementById('auth').classList.remove('hide');
    document.getElementById('app').classList.add('hide');
    return;
  }
  document.getElementById('auth').classList.add('hide');
  document.getElementById('app').classList.remove('hide');
  document.querySelectorAll('.admin-only').forEach(el=>el.classList.toggle('hide', !auth.isAdmin()));
  idleLogout.start();
  absoluteTimeout.start();
  /* Show the welcome overlay on first sign-in per device (localStorage-tracked).
     Non-blocking — sits on top of the app; user dismisses with a big button. */
  welcome.maybeShow();

  /* First-login prompt: if profile not yet onboarded, send them to Profile */
  if(cache.me && !cache.me.onboarded){
    nav.go('profile');
  } else {
    nav.go('dashboard');
  }

  /* Start the reminders poller. Wrapped so a table-missing error (before
     Dan runs reminders.sql) doesn't take down boot. */
  try { reminders._startPolling(); } catch(e){ console.warn('reminders poller not started', e); }
  try { orders._startRetryPoll(); orders._refreshPendingBanner(); orders._refreshPaidBanner(); } catch(e){ console.warn('shopify retry poller not started', e); }
  } finally {
    /* Reset the guard so a future sign-in (after sign-out or refresh)
       can trigger boot again. */
    boot._running = false;
  }
}

/* ---------- FIRST-TIME WELCOME OVERLAY ---------- */
/* Shown once per device per user (localStorage flag). Explains the CRM
   in plain language, points at required Profile fields, tells them how
   to come back next time (bookmark / re-use invite link / magic link). */
const welcome = {
  maybeShow(){
    try {
      if(!cache.me || !cache.me.id) return;
      const key = 'reflect_welcomed_' + cache.me.id;
      if(localStorage.getItem(key)) return;
      welcome.show();
    } catch(_){ /* silent — localStorage may be disabled */ }
  },
  show(){
    const first = (cache.me.name || '').trim().split(/\s+/)[0] || 'there';
    const isRep = cache.me.role === 'rep';
    const inTest = !!(cache.me.test_mode && cache.me.role !== 'admin');
    /* Detect iOS Safari to give the right "Add to Home Screen" instruction */
    const ua = navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
    const isAndroid = /Android/.test(ua);
    const homeScreenTip = isIOS
      ? 'On iPhone/iPad: tap the <b>Share</b> icon (square with arrow) at the bottom of Safari → scroll down → <b>Add to Home Screen</b>. You get an app icon.'
      : isAndroid
      ? 'On Android: tap the <b>⋮ menu</b> in Chrome → <b>Install app</b> or <b>Add to Home screen</b>. You get an app icon.'
      : 'Bookmark this page (Ctrl/Cmd + D). Or use the sign-in link Dan sent you again — it always works.';

    const html = `
      <div id="reflect-welcome-overlay" style="
        position:fixed;inset:0;background:rgba(0,0,0,0.65);
        z-index:2147483647;display:flex;align-items:center;justify-content:center;
        padding:16px;overflow-y:auto;">
        <div style="
          background:var(--panel);color:var(--ink);
          max-width:520px;width:100%;border-radius:14px;padding:24px;
          box-shadow:0 20px 40px rgba(0,0,0,0.4);
          border:1px solid var(--line);">
          <h2 style="margin:0 0 6px;font-size:22px">👋 Welcome, ${esc(first)}!</h2>
          <p style="margin:0 0 16px;color:var(--muted);font-size:14px">You're signed in to the Reflect Co CRM.</p>

          ${inTest ? `
          <div style="background:#8a5a00;color:#fff;padding:10px 12px;border-radius:8px;font-size:13px;margin-bottom:16px">
            <b>🧪 You're in Test Mode</b> — feel free to click around. Nothing you do will create real orders, send real invoices, or affect the business. It's a full-featured sandbox.
          </div>` : ''}

          <div style="margin:0 0 16px">
            <div style="font-weight:600;margin-bottom:6px">A quick tour:</div>
            <ul style="margin:0;padding-left:18px;font-size:13px;line-height:1.7">
              <li>📇 <b>Accounts</b> — the retailers, spas, boutiques you sell to</li>
              <li>🧾 <b>Orders</b> — create + track wholesale orders</li>
              <li>📊 <b>Reports</b> — your sales and commission</li>
              <li>🔮 <b>Forecast</b> — set your monthly goals</li>
              <li>👤 <b>Profile</b> — your contact info (fill this out first — required)</li>
            </ul>
            <div style="font-size:12px;color:var(--muted);margin-top:8px">Tabs are at the bottom of the screen.</div>
          </div>

          <div style="background:var(--panel-2);border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:16px">
            <div style="font-weight:600;font-size:13px;margin-bottom:6px">📌 Save this page so you can come back easily:</div>
            <div style="font-size:13px;color:var(--ink-soft);line-height:1.6">${homeScreenTip}</div>
          </div>

          <div style="font-size:12px;color:var(--muted);margin-bottom:16px">
            <b>Next time you visit:</b> just come back to this URL and it'll remember you. If it doesn't, click <b>✉️ Email me a sign-in link</b> on the sign-in page — no password needed, ever.
          </div>

          <button
            id="reflect-welcome-close"
            style="width:100%;padding:14px;background:var(--accent);color:#fff;
                   border:none;border-radius:10px;font-size:15px;font-weight:600;
                   cursor:pointer">
            Got it — let's go →
          </button>
        </div>
      </div>
    `;
    const wrap = document.createElement('div');
    wrap.innerHTML = html;
    document.body.appendChild(wrap.firstElementChild);
    document.getElementById('reflect-welcome-close').onclick = welcome.dismiss;
  },
  dismiss(){
    try { localStorage.setItem('reflect_welcomed_' + cache.me.id, new Date().toISOString()); } catch(_){}
    const el = document.getElementById('reflect-welcome-overlay');
    if(el) el.remove();
  },
  /* Admin utility: reset per-device so you can re-see the welcome. */
  reset(){
    if(cache.me?.id) localStorage.removeItem('reflect_welcomed_' + cache.me.id);
    ui.toast('Welcome overlay reset — sign out + back in to see it.');
  }
};

/* Populate any statically-rendered state <select> elements in index.html
   (signup form, profile form) — the HTML file can't run JS at parse time
   so the options are injected here. Runs both immediately (in case the DOM
   is already ready) and on DOMContentLoaded (in case it isn't). */
(function populateStaticStateSelects(){
  const fill = () => {
    document.querySelectorAll('#su-state, #p-state').forEach(sel => {
      if(!sel || sel.options.length > 2) return; /* already populated */
      const current = sel.value || '';
      sel.innerHTML = usStateOptions(current);
    });
  };
  if(document.readyState !== 'loading') fill();
  else document.addEventListener('DOMContentLoaded', fill);
})();

sb.auth.onAuthStateChange((event) => {
  if(event === 'SIGNED_OUT') { try{ reminders._stopPolling(); }catch(_){} try{ orders._stopRetryPoll(); }catch(_){} location.reload(); return; }
  if(event === 'PASSWORD_RECOVERY') { auth._recoveryEvent = true; auth.applyRecoveryFlow(); return; }
  /* SIGNED_IN fires when Supabase parses an access_token out of the URL hash
     (magic-link click), when a password sign-in completes, and on TOKEN
     refresh. The initial boot() below runs synchronously with the client's
     hash parsing, so on a magic-link redirect boot often sees getSession()
     return null and shows the sign-in screen. Re-running boot() from this
     handler catches the just-parsed session and reveals the app.
     Guard so we don't double-boot when SIGNED_IN happens to fire twice. */
  if(event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED'){
    if(!window.__reflectBootAfterAuth){
      window.__reflectBootAfterAuth = true;
      boot();
    }
  }
});

/* Trap the browser's back-navigation (trackpad two-finger swipe on Mac,
   Cmd+[, Android back button) whenever a modal is open. Pushing the
   state right back cancels the navigation — the modal stays open and
   the form data the user is entering is preserved. When no modal is
   open, normal navigation proceeds. */
window.addEventListener('popstate', () => {
  const primary   = document.getElementById('modal-back');
  const secondary = document.getElementById('modal2-back');
  const modalOpen = secondary?.classList.contains('show') || primary?.classList.contains('show');
  if(modalOpen){
    try { history.pushState({ reflectModal: 'trap' }, ''); } catch(_) {}
  }
});

auth.applyRecoveryFlow();
boot();
