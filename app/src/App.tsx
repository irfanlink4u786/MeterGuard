import { useEffect, useState, type ReactNode } from 'react';
import { Activity, BarChart3, Camera, ClipboardList, FileText, Gauge, LogOut, Search, ShieldAlert, SlidersHorizontal, Upload, UserCog, History, KeyRound, Zap } from 'lucide-react';
import { db, type Me, type Role } from './lib/api';
import { useHashRoute } from './lib/util';
import { Loading } from './components/ui';
import Login, { ChangePassword } from './pages/Login';
import Overview from './pages/Overview';
import RunningBills from './pages/RunningBills';
import SiteDetail from './pages/SiteDetail';
import Reading from './pages/Reading';
import Baselines from './pages/Baselines';
import Cases from './pages/Cases';
import Criteria from './pages/Criteria';
import Users from './pages/Users';
import DataUpload from './pages/DataUpload';
import MyVisits from './pages/MyVisits';
import BillVsRms from './pages/BillVsRms';

interface NavItem { key: string; label: string; short: string; icon: ReactNode; roles: Role[]; mobile?: boolean }
const NAV: NavItem[] = [
  { key: 'overview', label: 'Executive Overview', short: 'Overview', icon: <BarChart3 size={18} />, roles: ['admin', 'rm', 'viewer'], mobile: true },
  { key: 'reading', label: 'Take Meter Reading', short: 'Reading', icon: <Camera size={18} />, roles: ['admin', 'rm', 'field'], mobile: true },
  { key: 'bills', label: 'Running Bill Forecast', short: 'Bills', icon: <Gauge size={18} />, roles: ['admin', 'rm', 'viewer', 'field'], mobile: true },
  { key: 'rms', label: 'Bill vs RMS', short: 'Bill/RMS', icon: <Activity size={18} />, roles: ['admin', 'rm', 'viewer'] },
  { key: 'site', label: 'Site Query', short: 'Site', icon: <Search size={18} />, roles: ['admin', 'rm', 'viewer', 'field'], mobile: true },
  { key: 'baselines', label: 'Bill Baselines (R0)', short: 'Bills R0', icon: <FileText size={18} />, roles: ['admin', 'rm'] },
  { key: 'cases', label: 'Case Register', short: 'Cases', icon: <ShieldAlert size={18} />, roles: ['admin', 'rm', 'viewer'] },
  { key: 'criteria', label: 'Criteria Revision', short: 'Criteria', icon: <SlidersHorizontal size={18} />, roles: ['admin', 'rm', 'field', 'viewer'] },
  { key: 'visits', label: 'My Visits', short: 'Visits', icon: <History size={18} />, roles: ['field', 'rm', 'admin'], mobile: true },
  { key: 'users', label: 'Users & Access', short: 'Users', icon: <UserCog size={18} />, roles: ['admin'] },
  { key: 'data', label: 'Data Upload', short: 'Data', icon: <Upload size={18} />, roles: ['admin'] },
  { key: 'account', label: 'Change Password', short: 'Password', icon: <KeyRound size={18} />, roles: ['admin', 'rm', 'field', 'viewer'] },
];

function toMe(u: any): Me {
  return {
    id: u.id, username: u.username ?? String(u.email ?? '').split('@')[0], name: u.user_metadata?.full_name ?? u.username,
    role: (u.app_metadata?.mg_role ?? 'viewer') as Role, regions: u.app_metadata?.regions ?? [],
    designation: u.user_metadata?.designation ?? null, mobile: u.user_metadata?.mobile ?? null,
    mustChange: u.app_metadata?.must_change_password === true,
  };
}

export default function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [page, args, go] = useHashRoute();

  useEffect(() => {
    const { data } = db.auth.onAuthStateChange((_e, s) => setMe(s ? toMe(s.user) : null));
    // Refresh role/regions from the server only when a stored session exists (avoids a 401 on the login screen).
    db.auth.getSession().then(({ data: s }) => { if (s.session) db.auth.getUser().then(({ data: d }) => { if (d.user) setMe(toMe(d.user)); }); });
    return () => data.subscription.unsubscribe();
  }, []);

  if (me === undefined) return <Loading text="Starting MeterGuard…" />;
  if (me === null) return <Login />;
  if (me.mustChange) return <ChangePassword me={me} forced />;

  const allowed = NAV.filter(n => n.roles.includes(me.role));
  const home = me.role === 'field' ? 'reading' : 'overview';
  const current = allowed.find(n => n.key === page) ? page : home;
  const nav = allowed.find(n => n.key === current)!;
  const mobileNav = allowed.filter(n => n.mobile).slice(0, 5);

  let body: ReactNode;
  switch (current) {
    case 'overview': body = <Overview go={go} />; break;
    case 'bills': body = <RunningBills go={go} />; break;
    case 'rms': body = <BillVsRms go={go} />; break;
    case 'site': body = <SiteDetail code={args[0]} me={me} go={go} />; break;
    case 'reading': body = <Reading code={args[0]} me={me} go={go} />; break;
    case 'baselines': body = <Baselines me={me} />; break;
    case 'cases': body = <Cases me={me} go={go} initialSite={args[0]} />; break;
    case 'criteria': body = <Criteria me={me} initialSite={args[0]} />; break;
    case 'users': body = <Users me={me} />; break;
    case 'data': body = <DataUpload />; break;
    case 'visits': body = <MyVisits me={me} go={go} />; break;
    case 'account': body = <ChangePassword me={me} />; break;
  }

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand"><div className="logo"><Zap size={22} /></div><div><b>METERGUARD</b><small>CP billing verification · Zong</small></div></div>
        {allowed.map(n => <button key={n.key} className={`nav ${n.key === current ? 'on' : ''}`} onClick={() => go(n.key)}>{n.icon}{n.label}</button>)}
        <div className="who">
          <b>{me.name}</b><br />
          {me.designation ?? me.role.toUpperCase()} · {me.regions.includes('*') || me.role === 'admin' ? 'All regions' : me.regions.join(', ') || 'No region'}
          <button className="nav" style={{ marginTop: 8, padding: '8px 0' }} onClick={() => db.auth.signOut()}><LogOut size={16} />Sign out</button>
        </div>
      </aside>
      <div className="main">
        <header className="top">
          <div><div className="crumb">MeterGuard · {me.regions.includes('*') || me.role === 'admin' ? 'Central Region' : me.regions.join(' & ')}</div><h1>{nav.label}</h1></div>
          <div className="row">
            <span className="badge t-ok hide-sm">● Online</span>
            <span className="small muted hide-sm">{me.name}</span>
            <button className="btn sm" onClick={() => db.auth.signOut()} title="Sign out"><LogOut size={15} /><span className="hide-sm">Sign out</span></button>
          </div>
        </header>
        <main className="content">{body}</main>
      </div>
      <nav className="bottom-nav">
        {mobileNav.map(n => <button key={n.key} className={n.key === current ? 'on' : ''} onClick={() => go(n.key)}>{n.icon}{n.short}</button>)}
        {allowed.length > mobileNav.length && <button className={!mobileNav.some(n => n.key === current) ? 'on' : ''} onClick={() => go('more')}><ClipboardList size={18} />More</button>}
      </nav>
      {page === 'more' && <MoreSheet items={allowed.filter(n => !n.mobile)} go={go} />}
    </div>
  );
}

function MoreSheet({ items, go }: { items: NavItem[]; go: (to: string) => void }) {
  return (
    <div className="drawer-back" onClick={() => history.back()}>
      <div className="drawer" style={{ height: 'auto', marginTop: 'auto', borderRadius: '16px 16px 0 0' }} onClick={e => e.stopPropagation()}>
        {items.map(n => <button key={n.key} className="btn block" style={{ justifyContent: 'flex-start' }} onClick={() => go(n.key)}>{n.icon}{n.label}</button>)}
        <button className="btn block danger" onClick={() => db.auth.signOut()}><LogOut size={18} />Sign out</button>
      </div>
    </div>
  );
}
