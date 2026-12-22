struct EndConfig { count:u32, minimum:f32, needStationary:u32, others:u32 }
struct Sample { box:vec4f, stamp:vec2u, classId:u32, hasMetric:u32, evidence:vec4f }
struct TimeRange {first:vec2u,last:vec2u}
@group(0) @binding(0) var<uniform> cfg:EndConfig;
@group(0) @binding(1) var<storage,read> samples:array<Sample>;
@group(0) @binding(2) var<storage,read_write> work:array<u32>;
@group(0) @binding(3) var<storage,read_write> out:array<u32>;
@group(0) @binding(4) var<storage,read> spans:array<TimeRange>;
@group(0) @binding(5) var<storage,read> confirmed:array<TimeRange>;
const END:u32=0xffffffffu;
fn atWord(col:u32,i:u32)->u32{return work[col*cfg.count+i];}
fn put(col:u32,i:u32,v:u32){work[col*cfg.count+i]=v;}
// Group stationary-suppression samples by class and the last box, preserving the
// original tie order. Lists link record indices, never decoded frame resources.
@compute @workgroup_size(1)
fn subtracks(){
  var groups=0u;
  for(var i=0u;i<cfg.count;i++){
    out[i+1u]=1u;if(cfg.needStationary==0u){continue;}
    let s=samples[i];var winner=END;var best=0.;
    for(var j=0u;j<groups;j++){let root=atWord(3u,j);let last=atWord(1u,root);let prev=samples[last];
      if(secondsBetween(prev.stamp,s.stamp)>=0. || s.classId!=prev.classId){continue;}
      let overlap=boxIoU(prev.box,s.box);
      if(overlap>=.25 && overlap>best){best=overlap;winner=root;}}
    if(winner==END){winner=i;put(3u,groups,i);groups++;}
    else{put(2u,atWord(1u,winner),i);}
    put(0u,i,winner);put(1u,winner,i);put(2u,i,END);
  }
}
// Median >= threshold can be decided with one pass. For an even split only the
// largest lower value and the smallest upper value contribute to the median.
struct MedianTest {n:u32,above:u32,low:f32,high:f32}
fn update(s:MedianTest,v:f32,t:f32)->MedianTest{
  var b=s;b.n++;if(v>=t){b.above++;b.high=min(b.high,v);}else{b.low=max(b.low,v);}return b;
}
fn atLeast(s:MedianTest,t:f32)->bool{
  if(s.n==0u){return false;}
  if(s.above*2u!=s.n){return s.above*2u>s.n;}
  return (s.low+s.high)*.5>=t;
}
@compute @workgroup_size(64)
fn stationary(@builtin(global_invocation_id) id:vec3u){
  let root=id.x;if(root>=cfg.count || cfg.needStationary==0u || atWord(0u,root)!=root){return;}
  let empty=MedianTest(0u,0u,-1.e20,1.e20);var zp=empty;var zr=empty;var flow=empty;
  var diag=0.;var count=0u;var i=root;
  var cornerLow=vec2f(1.);var cornerHigh=vec2f(0.);var endLow=vec2f(1.);var endHigh=vec2f(0.);
  var centerLow=vec2f(1.);var centerHigh=vec2f(0.);var maxArea=0.;
  while(i!=END){
    let s=samples[i];if(s.hasMetric!=0u){
      zp=update(zp,s.evidence.x,.86);zr=update(zr,s.evidence.y,.65);
      if(s.evidence.z>=0.){flow=update(flow,s.evidence.z,.75);}}
    // A single failing pair certifies motion; long tracks usually leave here.
    if(boxIoU(samples[root].box,s.box)<.78){return;}
    let edge=s.box.xy+s.box.zw;let center=s.box.xy+s.box.zw*.5;
    cornerLow=min(cornerLow,s.box.xy);cornerHigh=max(cornerHigh,s.box.xy);
    endLow=min(endLow,edge);endHigh=max(endHigh,edge);
    centerLow=min(centerLow,center);centerHigh=max(centerHigh,center);
    maxArea=max(maxArea,s.box.z*s.box.w);diag+=length(s.box.zw);count++;i=atWord(2u,i);
  }
  if(count<2u || zp.n<2u || !atLeast(zp,.86) || !atLeast(zr,.65) || atLeast(flow,.75)){return;}
  let scale=max(.000001,diag/f32(count));let intersection=max(vec2f(0.),endLow-cornerHigh);
  let inter=intersection.x*intersection.y;
  let certified=inter/max(.000001,2.*maxArea-inter)>=.78 && length(centerHigh-centerLow)/scale<.06;
  if(!certified){
    i=root;while(i!=END){let a=samples[i].box;var j=atWord(2u,i);
      while(j!=END){let b=samples[j].box;
        if(boxIoU(a,b)<.78 || length(a.xy+a.zw*.5-b.xy-b.zw*.5)/scale>=.06){return;}
        j=atWord(2u,j);}i=atWord(2u,i);}
  }
  i=root;while(i!=END){out[1u+i]=0u;i=atWord(2u,i);}
}
@compute @workgroup_size(1)
fn confirm(){
  var first=END;var last=END;
  for(var i=0u;i<cfg.count;i++){if(out[1u+i]!=0u){first=min(first,i);last=i;}}
  out[0]=0u;if(first!=END){
    if(secondsBetween(samples[last].stamp,samples[first].stamp)+.0000001>=cfg.minimum){out[0]=1u;}}
}
@compute @workgroup_size(64)
fn uncovered(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=cfg.count){return;}let sp=spans[i];out[i]=0u;
  if(secondsBetween(sp.last,sp.first)+.0000001<cfg.minimum){return;}
  for(var j=0u;j<cfg.others;j++){let t=confirmed[j];
    if(secondsBetween(t.first,sp.last)<=.05 && secondsBetween(t.last,sp.first)>=-.05){return;}}
  out[i]=1u;
}
