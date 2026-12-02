using System;using System.IO;using System.Diagnostics;using System.Threading;using System.Reflection;using System.Web.Script.Serialization;
public static class TinyChild {
 public static int Main(string[] args){string mode=args[0],root=args[1];if(mode!="parent"&&mode!="leaf")return 64;var p=Process.GetCurrentProcess();string ready=Path.Combine(root,mode+".json");File.WriteAllText(ready+".tmp",new JavaScriptSerializer().Serialize(new{pid=p.Id,creation_utc=p.StartTime.ToUniversalTime().ToString("o"),executable=p.MainModule.FileName,command=Environment.CommandLine,role=mode}));File.Move(ready+".tmp",ready);
  if(mode=="parent"){var start=new ProcessStartInfo{FileName=Assembly.GetExecutingAssembly().Location,Arguments="leaf \""+root+"\"",UseShellExecute=false,CreateNoWindow=true};using(var leaf=Process.Start(start)){} }
  while(!File.Exists(Path.Combine(root,"release-"+mode)))Thread.Sleep(20);return 0;
 }
}
