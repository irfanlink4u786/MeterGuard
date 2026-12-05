import { useState, type FormEvent } from 'react';
import { KeyRound, Zap } from 'lucide-react';
import { db, admin, isNative, serverUrl, setServerUrl, type Me } from '../lib/api';
import { useToast } from '../components/ui';

export default function Login() {
  const [username, setU] = useState(''), [password, setP] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const [server, setServer] = useState(serverUrl()), [editServer, setEditServer] = useState(isNative && !serverUrl());
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr('');
    if (editServer) {
      if (!/^https:\/\/[^\s/]+\.[^\s/]+/.test(server.trim())) return setErr('Enter the server address, e.g. https://meterguard.example.workers.dev');
      try {
        const r = await fetch(server.trim().replace(/\/+$/, '') + '/api/health');
        if (!r.ok || !(await r.json()).ok) throw new Error();
      } catch { return setErr('Cannot reach MeterGuard at that address. Check it and your internet connection.'); }
      if (server.trim().replace(/\/+$/, '') !== serverUrl()) { setServerUrl(server); return; }
      setEditServer(false);
    }
    setBusy(true);
    const { error } = await db.auth.signInWithPassword({ email: username.trim().toLowerCase(), password });
    setBusy(false);
    if (error) setErr(error.message === 'Invalid login credentials' ? 'Username or password is incorrect.' : error.message);
  }
  return (
    <div className="login">
      <form className="card grid" style={{ gap: 14 }} onSubmit={submit}>
        <div className="row"><div className="brand" style={{ padding: 0 }}><div className="logo"><Zap size={22} /></div></div>
          <div><h1>MeterGuard</h1><div className="muted small">CP electricity billing verification · Zong Central</div></div></div>
        {editServer && <label className="f">Server address<small>Given by your administrator (asked once on this phone)</small>
          <input inputMode="url" autoCapitalize="none" placeholder="https://meterguard.….workers.dev" value={server} onChange={e => setServer(e.target.value)} /></label>}
        <label className="f">Username<input autoFocus autoCapitalize="none" autoComplete="username" value={username} onChange={e => setU(e.target.value)} placeholder="e.g. c1rm, meter, or your user ID" required /></label>
        <label className="f">Password<input type="password" autoComplete="current-password" value={password} onChange={e => setP(e.target.value)} required /></label>
        {err && <div className="err">{err}</div>}
        <button className="btn primary block" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <div className="muted small">Every reading is recorded with your name, time and location. Ask your RM or the administrator for an account.</div>
        {isNative && !editServer && <button type="button" className="btn ghost sm" onClick={() => setEditServer(true)}>Server: {serverUrl() || 'not set'} · change</button>}
      </form>
    </div>
  );
}

export function ChangePassword({ me, forced = false }: { me: Me; forced?: boolean }) {
  const [current, setC] = useState(''), [p1, setP1] = useState(''), [p2, setP2] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const toast = useToast();
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr('');
    if (p1.length < 8) return setErr('Use at least 8 characters.');
    if (p1 !== p2) return setErr('The two passwords do not match.');
    setBusy(true);
    try {
      if (forced) { await admin('change-own-password', { password: p1 }); await db.auth.refreshSession(); }
      else {
        const { error } = await db.auth.updateUser({ password: p1, current_password: current } as never);
        if (error) throw new Error(error.message);
      }
      toast('Password changed');
      setC(''); setP1(''); setP2('');
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  const form = (
    <form className="card grid" style={{ gap: 12, maxWidth: 440 }} onSubmit={submit}>
      <div className="row"><KeyRound size={20} /><h2>{forced ? 'Set your own password' : 'Change password'}</h2></div>
      {forced && <div className="muted small">Welcome {me.name}. Your account was created with a temporary password. Choose a new one (at least 8 characters) before continuing.</div>}
      {!forced && <label className="f">Current password<input type="password" autoComplete="current-password" value={current} onChange={e => setC(e.target.value)} required /></label>}
      <label className="f">New password<input type="password" autoComplete="new-password" value={p1} onChange={e => setP1(e.target.value)} required /></label>
      <label className="f">Repeat new password<input type="password" autoComplete="new-password" value={p2} onChange={e => setP2(e.target.value)} required /></label>
      {err && <div className="err">{err}</div>}
      <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save password'}</button>
      {forced && <button type="button" className="btn ghost" onClick={() => db.auth.signOut()}>Sign out</button>}
    </form>
  );
  return forced ? <div className="login">{form}</div> : form;
}
