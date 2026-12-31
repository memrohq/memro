// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifiedBinary } from "../../cli/src/blood-download.js";

const here = fileURLToPath(import.meta.url);
const name = "co.memro.blood";
const xml = s => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const unit = s => '"'+s.replaceAll("\\","\\\\").replaceAll('"','\\"').replaceAll("%","%%").replaceAll("$",()=>"$$")+'"';
const ps = s => "'"+s.replaceAll("'","''")+"'";

export function plan(platform,home,node,script,install) {
  const args=[node,script,"run",home];
  if (args.some(a=>/[\x00-\x1f]/.test(a))) throw Error("Invalid path");
  if (platform==="darwin") return {
    file:path.join(home,"Library/LaunchAgents",name+".plist"),
    data:'<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>'+name+
      '</string><key>ProgramArguments</key><array>'+args.map(a=>'<string>'+xml(a)+'</string>').join("")+
      '</array><key>RunAtLoad</key><true/></dict></plist>\n',
  };
  if (platform==="linux") return {
    file:path.join(home,".config/systemd/user",name+".service"),
    data:"[Unit]\nDescription=Memro offline coordinator\n[Service]\nExecStart="+args.map(unit).join(" ")+
      "\n[Install]\nWantedBy=default.target\n",
    command:["systemctl",["--user",install?"enable":"disable",name+".service"]],
  };
  if (platform!=="win32") throw Error("Unsupported platform");
  const cmd = args.slice(1).map(a=>'"'+a+'"').join(" ");
  const source = "$ErrorActionPreference='Stop';$u=[Security.Principal.WindowsIdentity]::GetCurrent().Name;"+
    "$name='Memro Blood '+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;"+
    (install ? "$a=New-ScheduledTaskAction -Execute "+ps(node)+" -Argument "+ps(cmd)+";"+
      "$t=New-ScheduledTaskTrigger -AtLogOn -User $u;"+
      "$p=New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited;"+
      "$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero);"+
      "if(Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction SilentlyContinue){throw 'Already installed'};"+
      "Register-ScheduledTask -TaskName $name -Action $a -Trigger $t -Principal $p -Settings $s" :
      "$a=(Get-ScheduledTask -TaskName $name -TaskPath '\\').Actions;"+
      "if($a.Count -ne 1 -or $a.Execute -ne "+ps(node)+" -or $a.Arguments -ne "+ps(cmd)+"){throw 'Unexpected task'};"+
      "Unregister-ScheduledTask -TaskName $name -TaskPath '\\' -Confirm:$false");
  return {command:["powershell.exe",["-NoProfile","-NonInteractive","-Command",source]]};
}

// Registration affects the next login. Never stop an active session here.
export function apply({file,data,command},install,invoke=execFileSync) {
  if (install && file) {
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,data,{flag:"wx",mode:0o600});
  } else if (file && (!fs.lstatSync(file).isFile() || fs.readFileSync(file,"utf8")!==data)) {
    throw Error("Refusing to remove a different service");
  }
  try {
    if (command) invoke(...command,{stdio:"inherit",windowsHide:true});
  } catch (error) {
    if (file && install) fs.unlinkSync(file);
    throw error;
  }
  if (file && !install) fs.unlinkSync(file);
}

export function selected(home) {
  const dir=path.join(home,".memro");
  const read=name=>JSON.parse(fs.readFileSync(path.join(dir,name),"utf8"));
  const cfg=read("local.json"), creds=read("credentials.json");
  if (cfg.enabled!==true || creds.mode!=="local" ||
      creds.local_stack || creds.api_key) return;
  if (cfg.engine===undefined || cfg.engine==="node") return "node";
  if (cfg.engine!=="blood") return;
  const bin=path.join(dir,"bin",process.platform==="win32"?"memro-blood.exe":"memro-blood");
  if (verifiedBinary(bin)) return bin;
}

if (path.resolve(process.argv[1])===here) {
  const [action,profile,...extra]=process.argv.slice(2);
  const home=os.homedir();
  if (action==="run" && profile===home && !extra.length) {
    const bin=selected(home);
    if (bin==="node") {
      process.env.MEMRO_HOME=home;
      process.env.MEMRO_OFFLINE="1";
      process.chdir(home);
      const {serve}=await import("../../cli/src/local.js");
      const service=await serve({port:0,cloud:null,loadCloud:()=>null,onHomeGone:()=>process.exit(0)});
      for (const signal of ["SIGINT","SIGTERM"]) process.once(signal,()=>{
        service.close();
        process.exit(0);
      });
    } else if (bin) {
      const result=spawnSync(bin,["--offline"],{stdio:"ignore",windowsHide:true,cwd:home,
        env:{MEMRO_HOME:home,HOME:home,USERPROFILE:home,MEMRO_LOCAL_PORT:"0",SystemRoot:process.env.SystemRoot}});
      process.exitCode=result.status===3 ? 0 : result.status??1;
    }
  } else {
    if (profile!==undefined || !["install","uninstall"].includes(action)) throw Error("Specify install or uninstall");
    const install=action==="install";
    if (install && !selected(home)) throw Error("Enable offline mode first and verify any selected Blood binary");
    apply(plan(process.platform,home,process.execPath,here,install),install);
  }
}
