import { useState } from 'react';
import { Download, UserPlus } from 'lucide-react';
import { admin, DESIGNATIONS, SUB_REGIONS, type Me, type Role } from '../lib/api';
import { downloadCsv, dt, useAsync } from '../lib/util';
import { DataTable, Drawer, ErrorBox, Loading, Tone, useToast } from '../components/ui';

interface U { id: string; username: string; full_name: string; designation: string | null; mobile: string | null; role: Role; active: number; must_change_password: number; last_login_at: string | null; regions: string | null }
const ROLES: { v: Role; label: string }[] = [
  { v: 'field', label: 'Field — submit readings (security, fueling, CO, GTL, telco)' },
  { v: 'rm', label: 'RM / manager — dashboards, bills, cases' },
  { v: 'viewer', label: 'Viewer — read only (DD, RCTO, HQ)' },
  { v: 'admin', label: 'Administrator — everything' },
];
const tempPassword = () => 'Mg-' + Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, '0')).join('');

export default function Users({ me }: { me: Me }) {
  const toast = useToast();
  const users = useAsync(() => admin<{ users: U[] }>('list-users').then(r => r.users), []);
  const [edit, setEdit] = useState<Partial<U> & { regionsList?: string[]; isNew?: boolean } | null>(null);
  const [issued, setIssued] = useState<{ username: string; password: string } | null>(null);

  async function run(fn: () => Promise<unknown>, msg: string) {
    try { await fn(); toast(msg); users.reload(); return true; } catch (e) { toast(e instanceof Error ? e.message : String(e), true); return false; }
  }
  async function save() {
    if (!edit) return;
    const regions = edit.role === 'admin' ? [] : edit.regionsList ?? [];
    if (edit.isNew) {
      const password = tempPassword();
      if (await run(() => admin('create-user', { username: edit.username, full_name: edit.full_name, designation: edit.designation, mobile: edit.mobile, role: edit.role, regions, password }), 'User created')) {
        setIssued({ username: edit.username!, password }); setEdit(null);
      }
    } else if (await run(async () => {
      await admin('update-user', { username: edit.username, full_name: edit.full_name, designation: edit.designation ?? null, mobile: edit.mobile ?? null, role: edit.role });
      await admin('set-regions', { username: edit.username, regions });
    }, 'User updated')) setEdit(null);
  }
  async function reset(u: U) {
    const password = tempPassword();
    if (await run(() => admin('reset-password', { username: u.username, password }), 'Password reset')) setIssued({ username: u.username, password });
  }

  if (users.loading && !users.data) return <Loading />;
  if (users.error) return <ErrorBox error={users.error} retry={users.reload} />;
  const list = users.data ?? [];
  return (
    <>
      <div className="card">
        <div className="card-head">
          <div><h2>Users & access</h2><div className="muted small">Give every security supervisor, fueling supervisor, CO, GTL and telco their own login so each reading is traceable to a person.</div></div>
          <div className="row">
            <button className="btn" onClick={() => downloadCsv('MeterGuard_Users.csv', ['Username', 'Name', 'Designation', 'Mobile', 'Role', 'Regions', 'Active', 'Last login'], list.map(u => [u.username, u.full_name, u.designation, u.mobile, u.role, u.regions, u.active ? 'Yes' : 'No', u.last_login_at]))}><Download size={15} />Export</button>
            <button className="btn primary" onClick={() => setEdit({ isNew: true, role: 'field', regionsList: [], designation: 'Security Supervisor' })}><UserPlus size={15} />Add user</button>
          </div>
        </div>
        {issued && <div className="okmsg" style={{ marginBottom: 10 }}>Temporary password for <b>{issued.username}</b>: <code style={{ fontSize: 15 }}>{issued.password}</code> — share it privately. The user must change it at first login. <button className="btn sm" onClick={() => setIssued(null)}>Done</button></div>}
        <DataTable rows={list} onRow={u => setEdit({ ...u, regionsList: (u.regions ?? '').split(', ').filter(Boolean) })} cols={[
          { key: 'username', label: 'Username' }, { key: 'full_name', label: 'Name' }, { key: 'designation', label: 'Designation', hideSm: true },
          { key: 'role', label: 'Role', render: u => <Tone tone={u.role === 'admin' ? 'bad' : u.role === 'rm' ? 'info' : u.role === 'field' ? 'ok' : 'muted'}>{u.role}</Tone> },
          { key: 'regions', label: 'Regions', render: u => u.role === 'admin' ? 'All' : u.regions === '*' ? 'All' : u.regions ?? <span style={{ color: 'var(--bad)' }}>None</span> },
          { key: 'active', label: 'Status', render: u => !u.active ? <Tone tone="muted">Inactive</Tone> : u.must_change_password ? <Tone tone="warn">Awaiting first login</Tone> : <Tone tone="ok">Active</Tone> },
          { key: 'last_login_at', label: 'Last login', hideSm: true, render: u => dt(u.last_login_at) },
          { key: 'x', label: '', render: u => u.id === me.id ? null : <div className="row" onClick={e => e.stopPropagation()}>
            <button className="btn sm" onClick={() => reset(u)}>Reset password</button>
            <button className="btn sm" onClick={() => run(() => admin('set-active', { username: u.username, active: !u.active }), u.active ? 'Deactivated' : 'Activated')}>{u.active ? 'Deactivate' : 'Activate'}</button>
          </div> },
        ]} />
      </div>
      {edit && <Drawer title={edit.isNew ? 'Add user' : `Edit ${edit.username}`} onClose={() => setEdit(null)}>
        <label className="f">Username<small>Letters, digits, dot or dash — e.g. ss.ali.c6 or 03001234567</small><input value={edit.username ?? ''} disabled={!edit.isNew} onChange={e => setEdit({ ...edit, username: e.target.value.toLowerCase().trim() })} /></label>
        <label className="f">Full name<input value={edit.full_name ?? ''} onChange={e => setEdit({ ...edit, full_name: e.target.value })} /></label>
        <div className="grid g2">
          <label className="f">Designation<select value={edit.designation ?? ''} onChange={e => setEdit({ ...edit, designation: e.target.value })}><option value="">—</option>{DESIGNATIONS.map(d => <option key={d}>{d}</option>)}</select></label>
          <label className="f">Mobile<input value={edit.mobile ?? ''} onChange={e => setEdit({ ...edit, mobile: e.target.value })} placeholder="03XXXXXXXXX" /></label>
        </div>
        <label className="f">Role<select value={edit.role} onChange={e => setEdit({ ...edit, role: e.target.value as Role })}>{ROLES.map(r => <option key={r.v} value={r.v}>{r.label}</option>)}</select></label>
        {edit.role !== 'admin' && <div className="f" style={{ fontSize: 12, fontWeight: 600 }}>Sub-regions
          <div className="row" style={{ marginTop: 6 }}>
            {['*', ...SUB_REGIONS].map(r => <label key={r} className="row small" style={{ gap: 4 }}><input type="checkbox" checked={edit.regionsList?.includes(r) ?? false}
              onChange={e => setEdit({ ...edit, regionsList: e.target.checked ? [...(edit.regionsList ?? []), r] : (edit.regionsList ?? []).filter(x => x !== r) })} />{r === '*' ? 'All regions' : r}</label>)}
          </div></div>}
        <button className="btn primary" disabled={!edit.username || !edit.full_name || (edit.role !== 'admin' && !edit.regionsList?.length)} onClick={save}>{edit.isNew ? 'Create user and show temporary password' : 'Save changes'}</button>
      </Drawer>}
    </>
  );
}
