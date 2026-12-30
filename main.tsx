import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';
class RecoveryBoundary extends React.Component<{children:React.ReactNode},{failed:boolean}>{
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  componentDidCatch(error:unknown){console.error('Meter Guard interrupted',error);}
  render(){return this.state.failed?<div style={{padding:24,maxWidth:480,margin:'10vh auto',fontFamily:'sans-serif'}}><h2>Meter Guard was interrupted</h2><p>Reopen the app to recover any locally saved draft. Do not clear app data.</p><button className="primary" onClick={()=>location.reload()}>Reopen Meter Guard</button></div>:this.props.children;}
}
ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><RecoveryBoundary><App/></RecoveryBoundary></React.StrictMode>);
if ('serviceWorker' in navigator && location.protocol === 'https:') window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
