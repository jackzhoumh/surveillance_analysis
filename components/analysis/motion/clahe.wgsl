// Source notices are distributed in third_party/opencv/MOTION-NOTICES.txt.
// OpenCV 5.1 RGB <-> YCrCb coefficients and CLAHE clip redistribution.
struct Params {w:u32,h:u32,tw:u32,th:u32,clip:u32,enabled:u32,lutScale:f32,invTw:f32,invTh:f32}
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var<uniform> p:Params;
@group(0) @binding(2) var<storage,read> gamma:array<u32>;
@group(0) @binding(3) var<storage,read_write> lut:array<u32>;
@group(0) @binding(4) var result:texture_storage_2d<rgba8unorm,write>;
var<workgroup> hist:array<atomic<u32>,256>;
var<workgroup> clipped:atomic<u32>;
var<workgroup> prefix:array<u32,256>;
fn down(x:i32)->i32{return (x+8192)>>14u;}
fn rgb(q:vec2i)->vec3i{return vec3i(round(textureLoad(source,q,0).rgb*255.));}
fn luma(c:vec3i)->i32{return down(dot(c,vec3i(4899,9617,1868)));}
fn reflect101(a:u32,n:u32)->u32 {
  if(a<n){return a;} return 2u*(n-1u)-a;
}
fn evenRound(x:f32)->u32 {
  let a=u32(floor(x));let d=x-f32(a);
  return a+select(0u,1u,d>0.5 || (d==0.5 && (a&1u)!=0u));
}
@compute @workgroup_size(256)
fn histograms(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) tile:vec3u) {
  for(var i=lane;i<p.tw*p.th;i+=256u) {
    let x=reflect101(tile.x*p.tw+i%p.tw,p.w);
    let y=reflect101(tile.y*p.th+i/p.tw,p.h);
    atomicAdd(&hist[gamma[luma(rgb(vec2i(i32(x),i32(y))))]],1u);
  }
  workgroupBarrier();
  var count=atomicLoad(&hist[lane]);
  if(count>p.clip){atomicAdd(&clipped,count-p.clip);count=p.clip;}
  workgroupBarrier();
  let excess=atomicLoad(&clipped);let rem=excess%256u;
  let step=max(1u,256u/max(1u,rem));
  count+=excess/256u+select(0u,1u,lane%step==0u && lane/step<rem);
  prefix[lane]=count;
  workgroupBarrier();
  for(var gap=1u;gap<256u;gap*=2u){
    var addition=0u;
    if(lane>=gap){addition=prefix[lane-gap];}
    workgroupBarrier();prefix[lane]+=addition;workgroupBarrier();
  }
  lut[256u*(tile.x+8u*tile.y)+lane]=min(255u,evenRound(f32(prefix[lane])*p.lutScale));
}
fn lookup(tile:vec2i,y:u32)->f32{
  let t=clamp(tile,vec2i(0),vec2i(7));return f32(lut[256*(t.x+8*t.y)+i32(y)]);
}
@compute @workgroup_size(8,8)
fn enhance(@builtin(global_invocation_id) id:vec3u){
  if(id.x>=p.w || id.y>=p.h){return;}
  let c=rgb(vec2i(id.xy));let y=luma(c);
  if(p.enabled==2u){
    let v=(77*c.r+150*c.g+29*c.b)>>8u;
    let ny=f32(gamma[v]);
    let gain=min(2.4,select(select(1.,1.+ny/32.,ny>0.),ny/max(1.,f32(v)),v>2));
    let lifted=clamp(floor(vec3f(c)*gain+max(0.,ny-f32(v)*gain)+.5),vec3f(0.),vec3f(255.));
    textureStore(result,vec2i(id.xy),vec4f(lifted/255.,1.));return;
  }
  let cr=clamp(down((c.r-y)*11682)+128,0,255)-128;
  let cb=clamp(down((c.b-y)*9241)+128,0,255)-128;
  let mapped=gamma[y];var brightness=i32(mapped);
  if(p.enabled!=0u){
    let coord=min(vec2f(8.),vec2f(id.xy)*vec2f(p.invTw,p.invTh))-vec2f(.5);
    let t=vec2i(floor(coord));let f=fract(coord);
    let a=min(255.,lookup(t,mapped)*(1.-f.x))+min(255.,lookup(t+vec2i(1,0),mapped)*f.x);
    let b=min(255.,lookup(t+vec2i(0,1),mapped)*(1.-f.x))+min(255.,lookup(t+vec2i(1,1),mapped)*f.x);
    brightness=i32(evenRound(min(255.,a*(1.-f.y))+min(255.,b*f.y)));
  }
  let out=clamp(vec3i(brightness)+vec3i(down(22987*cr),down(-11698*cr-5636*cb),down(29049*cb)),vec3i(0),vec3i(255));
  textureStore(result,vec2i(id.xy),vec4f(vec3f(out)/255.,1.));
}
