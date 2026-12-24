import Foundation
import CoreServices
import Darwin

// One grouped FSEventStream. Only boundary ancestors use vnode observers;
// HOME itself is never an FSEventStream root. No source files are read here.
struct Subscription {
 let id: String, path: String, recursive: Bool, discovery: Bool
 let names: Set<String>, children: Set<String>, guardOnly: Bool
}
var subscriptions: [String: Subscription] = [:]
var direct: [String: [Subscription]] = [:]
var recursive: [String: [Subscription]] = [:]
final class RecursiveNode {
 var terminal = false
 var children: [String: RecursiveNode] = [:]
}
var recursiveRoot = RecursiveNode()
func indexRecursive(_ paths: Dictionary<String,[Subscription]>.Keys) -> RecursiveNode {
 let root = RecursiveNode()
 for path in paths {
  var node = root
  for segment in path.utf8.split(separator: 47) {
   let key = String(decoding:segment,as:UTF8.self)
   if let child = node.children[key] {node = child}
   else {let child = RecursiveNode(); node.children[key] = child; node = child}
  }
  node.terminal = true
 }
 return root
}
// The positive case uses the original deepest-first matcher verbatim. A root
// subscription always admits; ordinary unrelated paths stop at the first
// unmatched component, without constructing every ancestor via Foundation.
func mayHaveRecursiveAncestor(_ path:String) -> Bool {
 var node = recursiveRoot
 var suffix = path.utf8[...]
 while !node.terminal {
  if node.children.isEmpty || suffix.isEmpty {return false}
  if suffix.first == 47 {suffix = suffix.dropFirst(); continue}
  let end = suffix.firstIndex(of: 47) ?? suffix.endIndex
  let key = String(decoding:suffix[..<end],as:UTF8.self)
  guard let child = node.children[key] else {return false}
  node = child
  suffix = suffix[end...]
 }
 return true
}
var stream: FSEventStreamRef?
var boundaries: [DispatchSourceFileSystemObject] = []
var rawEvents=0, emittedEvents=0, eventBatches=0
let home = FileManager.default.homeDirectoryForCurrentUser.path
func output(_ value: [String: Any]) {
 do {let data=try JSONSerialization.data(withJSONObject:value,options:[.sortedKeys]);FileHandle.standardOutput.write(data);FileHandle.standardOutput.write(Data([10]))}
 catch {exit(70)}
}
func fail(_ code: String) -> Never {output(["type":"fatal","code":code]);exit(71)}
func within(_ child:String,_ parent:String)->Bool {child==parent || child.hasPrefix(parent+"/")}
func emit(_ s:Subscription,_ name:String?,_ flags:FSEventStreamEventFlags) {
 emittedEvents += 1
 let rename = flags & FSEventStreamEventFlags(kFSEventStreamEventFlagItemCreated|kFSEventStreamEventFlagItemRemoved|kFSEventStreamEventFlagItemRenamed) != 0
 output(["type":"event","id":s.id,"event":rename ? "rename":"change","name":name as Any? ?? NSNull()])
}
// Stream identity loss requires reattachment. A userspace buffer overrun
// keeps the stream valid and requires full reconciliation of every root.
func coverageFailure(_ flags: FSEventStreamEventFlags) -> String? {
 let ordered: [(FSEventStreamEventFlags, String)] = [
  (FSEventStreamEventFlags(kFSEventStreamEventFlagKernelDropped), "native_kernel_dropped"),
  (FSEventStreamEventFlags(kFSEventStreamEventFlagEventIdsWrapped), "native_event_ids_wrapped"),
  (FSEventStreamEventFlags(kFSEventStreamEventFlagRootChanged), "native_root_changed"),
  (FSEventStreamEventFlags(kFSEventStreamEventFlagUserDropped), "native_user_dropped"),
  (FSEventStreamEventFlags(kFSEventStreamEventFlagMustScanSubDirs), "native_must_scan_subdirs")
 ]
 return ordered.first(where: { flags & $0.0 != 0 })?.1
}
func events(_ paths:[String],_ flags:UnsafePointer<FSEventStreamEventFlags>,_ count:Int) {
 rawEvents += count; eventBatches += 1
 defer {output(["type":"stats","rawEvents":rawEvents,"emittedEvents":emittedEvents,"eventBatches":eventBatches])}
 var reportedDrop = false
 for i in 0..<count {
  // FSEvents paths already name the watched namespace. Foundation standardizingPath
  // can rewrite existing /private/tmp paths to /tmp, while deleted paths retain
  // /private/tmp; that breaks matching against the canonical subscription keys.
  let f=flags[i],path=paths[i]
  if let reason = coverageFailure(f) {
   if reason != "native_user_dropped" {fail(reason)}
   if !reportedDrop {output(["type":"rescan","code":reason]); reportedDrop = true}
   continue
  }
  let parent=(path as NSString).deletingLastPathComponent,name=(path as NSString).lastPathComponent
  // Structural updates of a subscribed directory itself must refresh its
  // identity; ordinary child-file writes never become whole-tree hints.
  if f & FSEventStreamEventFlags(kFSEventStreamEventFlagItemRemoved|kFSEventStreamEventFlagItemRenamed) != 0 {
   for s in direct[path] ?? [] {emit(s,nil,f)}
  }
  for s in direct[parent] ?? [] {
   let dir=f & FSEventStreamEventFlags(kFSEventStreamEventFlagItemIsDir) != 0
   let structural=f & FSEventStreamEventFlags(kFSEventStreamEventFlagItemCreated|kFSEventStreamEventFlagItemRemoved|kFSEventStreamEventFlagItemRenamed) != 0
   if s.names.contains(name) || (s.discovery && structural && !name.hasPrefix(".") && name != "node_modules" && name != "Library" && (dir || s.children.contains(name))) {emit(s,name,f)}
  }
  if !mayHaveRecursiveAncestor(path) {continue}
  var ancestor=path
  while true {
   for s in recursive[ancestor] ?? [] {
    let rel=path==s.path ? "":String(path.dropFirst(s.path.count+1))
    if !rel.hasSuffix(".lock") {emit(s,rel.isEmpty ? nil:rel,f)}
   }
   let next=(ancestor as NSString).deletingLastPathComponent
   if next==ancestor || next.isEmpty {break};ancestor=next
  }
 }
}
let callback:FSEventStreamCallback = { _,_,count,eventPaths,eventFlags,_ in
 let paths=unsafeBitCast(eventPaths,to:NSArray.self) as! [String]
 events(paths,eventFlags,count)
}
func configure(_ request:[String:Any]) {
 guard let generation=request["generation"] as? Int, let records=request["subscriptions"] as? [[String:Any]],records.count<=20000 else {fail("invalid_plan")}
 var next:[String:Subscription]=[:]
 for r in records {
  guard let id=r["id"] as? String,let path=r["path"] as? String,path.hasPrefix("/"),let rec=r["recursive"] as? Bool,let discovery=r["discovery"] as? Bool,let guardOnly=r["guardOnly"] as? Bool,let names=r["names"] as? [String],let children=r["children"] as? [String],next[id]==nil else {fail("invalid_subscription")}
  next[id]=Subscription(id:id,path:path,recursive:rec,discovery:discovery,names:Set(names),children:Set(children),guardOnly:guardOnly)
 }
 let all=Set(next.values.filter{ !$0.guardOnly && $0.path != home && $0.path != "/" }.map{$0.path}).sorted{ $0.count < $1.count }
 var roots:[String]=[]
 for p in all {if !roots.contains(where:{within(p,$0)}) {roots.append(p)}}
 if roots.count>256 {fail("native_stream_root_limit")}
 if roots.contains(home) {fail("recursive_home_forbidden")}
 var created:FSEventStreamRef?
 if !roots.isEmpty {
  let opts=FSEventStreamCreateFlags(kFSEventStreamCreateFlagUseCFTypes|kFSEventStreamCreateFlagFileEvents|kFSEventStreamCreateFlagWatchRoot|kFSEventStreamCreateFlagNoDefer)
  guard let value=FSEventStreamCreate(nil,callback,nil,roots as CFArray,FSEventStreamEventId(kFSEventStreamEventIdSinceNow),0.05,opts) else {fail("stream_create_failed")}
  FSEventStreamSetDispatchQueue(value,DispatchQueue.main)
  guard FSEventStreamStart(value) else {FSEventStreamInvalidate(value);FSEventStreamRelease(value);fail("stream_start_failed")}
  created=value
 }
 let boundaryPaths=Set(next.values.filter{s in !roots.contains(where:{within(s.path,$0)})}.map{$0.path})
 if boundaryPaths.count>64 {fail("native_boundary_limit")}
 var guards:[DispatchSourceFileSystemObject]=[]
 for path in boundaryPaths {
  let fd=open(path,O_EVTONLY|O_CLOEXEC);if fd<0 {fail("boundary_open_failed")}
  let source=DispatchSource.makeFileSystemObjectSource(fileDescriptor:fd,eventMask:[.write,.delete,.rename,.revoke],queue:.main)
  source.setEventHandler {
   if !source.data.intersection([.delete,.rename,.revoke]).isEmpty {fail("boundary_identity_changed")}
   for s in direct[path] ?? [] {emit(s,nil,0)}
  }
  source.setCancelHandler {close(fd)};source.resume();guards.append(source)
 }
 let old=stream;stream=created
 subscriptions=next;direct=Dictionary(grouping:next.values.filter{ !$0.recursive },by:{$0.path});recursive=Dictionary(grouping:next.values.filter{$0.recursive},by:{$0.path})
 recursiveRoot=indexRecursive(recursive.keys)
 if let old=old {FSEventStreamStop(old);FSEventStreamInvalidate(old);FSEventStreamRelease(old)}
 for source in boundaries {source.cancel()};boundaries=guards
 output(["type":"ready","generation":generation,"subscriptions":next.count,"streamRoots":roots.count,"boundaryDescriptors":guards.count])
}
var fileLimit=rlimit()
if getrlimit(RLIMIT_NOFILE,&fileLimit) != 0 || fileLimit.rlim_cur < 4096 {fail("native_fd_limit_below_4096")}
DispatchQueue.global().async {
 var buffer=Data()
 while true {
  let chunk=FileHandle.standardInput.availableData
  if chunk.isEmpty {exit(0)};buffer.append(chunk)
  if buffer.count>16*1024*1024 {fail("input_limit")}
  while let end=buffer.firstIndex(of:10) {
   let line=buffer.prefix(upTo:end);buffer.removeSubrange(...end)
   guard let request=(try? JSONSerialization.jsonObject(with:line)) as? [String:Any] else {fail("invalid_json")}
   DispatchQueue.main.async {configure(request)}
  }
 }
}
dispatchMain()
