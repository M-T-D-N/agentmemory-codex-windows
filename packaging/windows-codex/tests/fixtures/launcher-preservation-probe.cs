using System;using System.IO;using System.Threading;using System.Diagnostics;using System.Reflection;using System.Web.Script.Serialization;
public static class LauncherProbe {
 public static volatile bool FailWait,FailQuery,JobClosed;public static IntPtr Job;public static int PrematureCloseAttempts,TerminationAttempts;
 public static ManualResetEvent WaitObserved,QueryObserved,RealActiveObserved;
 public static void Reset(){FailWait=false;FailQuery=false;JobClosed=false;Job=IntPtr.Zero;PrematureCloseAttempts=0;TerminationAttempts=0;WaitObserved=new ManualResetEvent(false);QueryObserved=new ManualResetEvent(false);RealActiveObserved=new ManualResetEvent(false);}
}
public static class LauncherPreservationFixture {
 static string home;static void Json(string path,object value){File.WriteAllText(path,new JavaScriptSerializer().Serialize(value));}
 static void Check(bool value,string text){if(!value)throw new Exception(text);}
 static void Await(Func<bool> predicate,string text){var end=DateTime.UtcNow.AddSeconds(15);while(DateTime.UtcNow<end){if(predicate())return;Thread.Sleep(20);}throw new Exception(text);}
 static bool Alive(int pid){try{using(var p=Process.GetProcessById(pid))return !p.HasExited;}catch(ArgumentException){return false;}}
 public static int Main(){home=Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);var results=new System.Collections.Generic.List<object>();
  foreach(string mode in new[]{"normal-descendant","wait-error","query-error"}){
   string root=Path.Combine(home,mode);Directory.CreateDirectory(root);LauncherProbe.Reset();LauncherProbe.FailWait=mode=="wait-error";LauncherProbe.FailQuery=mode=="query-error";
   int? code=null;string error=null;Exception testError=null;bool heldAtWait=false,heldAtQuery=false,heldWithRealActive=false;int parent=0,leaf=0;
   var method=typeof(AgentMemoryCodex.HiddenLauncher).GetMethod("RunOwnedChild",BindingFlags.NonPublic|BindingFlags.Static);
   var thread=new Thread(delegate(){try{code=(int)method.Invoke(null,new object[]{"task",root,Path.Combine(home,"tiny-child.exe"),new[]{"parent",root},null});}catch(TargetInvocationException failure){error=failure.InnerException.GetType().Name;}catch(Exception failure){error=failure.GetType().Name;}});thread.IsBackground=true;thread.Start();
   try {
    Await(()=>File.Exists(Path.Combine(root,"parent.json"))&&File.Exists(Path.Combine(root,"leaf.json")),"Own child startup missing");
    var ser=new JavaScriptSerializer();var a=ser.Deserialize<System.Collections.Generic.Dictionary<string,object>>(File.ReadAllText(Path.Combine(root,"parent.json")));var b=ser.Deserialize<System.Collections.Generic.Dictionary<string,object>>(File.ReadAllText(Path.Combine(root,"leaf.json")));parent=Convert.ToInt32(a["pid"]);leaf=Convert.ToInt32(b["pid"]);
    if(mode=="wait-error"){Check(LauncherProbe.WaitObserved.WaitOne(5000),"Wait fault not observed");Thread.Sleep(300);heldAtWait=thread.IsAlive&&Alive(parent)&&Alive(leaf)&&!LauncherProbe.JobClosed&&LauncherProbe.PrematureCloseAttempts==0;Check(heldAtWait,"Wait failure did not retain the live tree");LauncherProbe.FailWait=false;}
    File.WriteAllText(Path.Combine(root,"release-parent"),"explicit fixture owner release");Await(()=>!Alive(parent),"Parent normal exit unconfirmed");
    if(mode=="query-error"){Check(LauncherProbe.QueryObserved.WaitOne(5000),"Job query fault not observed");Thread.Sleep(300);heldAtQuery=thread.IsAlive&&Alive(leaf)&&!LauncherProbe.JobClosed&&LauncherProbe.PrematureCloseAttempts==0;Check(heldAtQuery,"Query failure did not retain Job");LauncherProbe.FailQuery=false;}
    Check(LauncherProbe.RealActiveObserved.WaitOne(5000),"Live descendant never observed by the real Job API");heldWithRealActive=thread.IsAlive&&Alive(leaf)&&!LauncherProbe.JobClosed&&LauncherProbe.PrematureCloseAttempts==0;Check(heldWithRealActive,"Live descendant Job closed early");
   }catch(Exception failure){testError=failure;}
   finally{
    LauncherProbe.FailWait=false;LauncherProbe.FailQuery=false;File.WriteAllText(Path.Combine(root,"release-parent"),"fixture owner cleanup");File.WriteAllText(Path.Combine(root,"release-leaf"),"fixture owner cleanup");
    if(!thread.Join(10000)){Console.Error.WriteLine("Preserving exact owned test tree; no force fallback");thread.Join();}
   }
   bool passed=testError==null&&LauncherProbe.JobClosed&&LauncherProbe.TerminationAttempts==0&&LauncherProbe.PrematureCloseAttempts==0&&!Alive(parent)&&!Alive(leaf)&&(mode=="wait-error"?error!=null:code==0&&error==null);
   var result=new{mode=mode,passed=passed,parent_pid=parent,leaf_pid=leaf,held_at_wait_fault=heldAtWait,held_at_query_fault=heldAtQuery,held_with_real_active_job=heldWithRealActive,return_code=code,original_error_type=error,test_error=testError==null?null:testError.Message,premature_close_attempts=LauncherProbe.PrematureCloseAttempts,termination_attempts=LauncherProbe.TerminationAttempts,job_closed=LauncherProbe.JobClosed,parent_exited=!Alive(parent),leaf_exited=!Alive(leaf)};
   results.Add(result);Json(Path.Combine(home,"results.json"),results);Console.WriteLine(new JavaScriptSerializer().Serialize(result));if(!passed)return 1;
  }return 0;
 }
}
