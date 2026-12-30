import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { countdown } from "./lib/quota-alerts";

function closePopup() {
  void getCurrentWindow().destroy();
}

export function QuotaPopup() {
  const params = new URLSearchParams(location.search);
  const remaining = Number(params.get("quota"));
  const reset = Number(params.get("reset"));
  const [seconds, setSeconds] = useState(12);
  useEffect(() => {
    const end = Date.now() + 12000;
    const timer = setInterval(() => {
      const left = Math.ceil((end - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(timer);
        closePopup();
      } else setSeconds(left);
    }, 250);
    return () => clearInterval(timer);
  }, []);
  const button = { border: 0, cursor: "pointer", fontSize: 16, borderRadius: 6 };
  return <main role="alert" style={{position:"fixed", inset:0, background:"white", color:"#202020", fontFamily:"PingFang SC, Microsoft YaHei, sans-serif"}}>
    <header style={{display:"flex",justifyContent:"space-between",padding:"14px 22px",alignItems:"center"}}>
      Juice　/　{params.get("preview")==="true" ? "模拟提醒（非实际用量）" : "额度提醒"}
      <button aria-label="关闭" style={{...button,background:"white",color:"#222",fontSize:22}} onClick={closePopup}>×</button>
    </header>
    <section style={{display:"flex",gap:20,padding:"14px 24px"}}>
      <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true">
        <path fill="#ffbd32" d="M32 2L63 59H1Z"/>
        <path stroke="#332500" strokeWidth="5" d="M32 22V41M32 46V51"/>
      </svg>
      <div style={{flex:1}}>
        <strong style={{fontSize:28,color:"#aa370a"}}>五小时额度仅剩 {remaining}%</strong>
        <p style={{margin:"14px 0 22px"}}>当前账号 · {reset > Date.now()/1000 ? countdown(reset,Date.now()/1000)+"后重置" : "等待刷新"}</p>
        <div style={{background:"#eee",borderRadius:6}}><div style={{height:9,width:remaining+"%",background:"#e95a21",borderRadius:6}} /></div>
      </div>
    </section>
    <footer style={{position:"absolute",bottom:0,left:0,right:0,display:"flex",alignItems:"center",justifyContent:"space-between",background:"#f3f3f3",padding:"16px 26px",color:"#555"}}>
      {seconds} 秒后自动关闭
      <button onClick={closePopup} style={{...button,background:"#0067c0",color:"white",padding:"10px 46px"}}>知道了</button>
    </footer>
  </main>;
}
