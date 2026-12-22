// Device-side ROI photometry, local-structure gate and four-connected foreground blobs.
// params: frame dimensions, ROI origin/size, sensitivity, night mode, history flags and dt.
struct Params { dims:vec2u, origin:vec2u, extent:vec2u, sensitivity:f32, night:u32,
  history:u32, dt:f32, hasForeground:u32, pad:u32 }
@group(0) @binding(0) var<uniform> p:Params;
@group(0) @binding(1) var<storage,read> rgba:array<u32>;
// Each record holds current, previous and lookback luma (low 8 bits) and signed Q8 contrast
// (high 16 bits), followed by the foreground and dark-foreground flags.
@group(0) @binding(2) var<storage,read> features:array<vec4u>;
@group(0) @binding(3) var<storage,read_write> scratch:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> out:array<u32>;
fn area()->u32{return p.extent.x*p.extent.y;}
fn inputIndex(i:u32)->u32{return (p.origin.y+i/p.extent.x)*p.dims.x+p.origin.x+i%p.extent.x;}
fn baseThreshold()->i32{return i32(floor(48.-0.4*p.sensitivity+0.5));}
fn threshold(a:u32,b:u32)->i32{
  let t=baseThreshold(); if(p.night==0u){return t;}
  let low=min(a,b);
  if(low<72u){return max(6,(t*5+4)>>3u);}
  if(low<112u){return max(7,(t*6+4)>>3u);}return t;
}
fn norm(v:u32)->i32{return bitcast<i32>(v)>>16u;}
fn writeF(i:u32,v:f32){out[i]=bitcast<u32>(v);}
fn readF(i:u32)->f32{return bitcast<f32>(out[i]);}

// The Theil-Sen fit consumes the same 4x4 stable tiles as weatherFit.
@compute @workgroup_size(16)
fn tiles(@builtin(local_invocation_index) tile:u32){
  let xy=vec2u(tile%4u,tile/4u);
  let a=xy*p.dims/4u;let b=(xy+1u)*p.dims/4u;
  var s=vec3u(0u);
  for(var y=a.y;y<b.y;y+=3u){for(var x=a.x;x<b.x;x+=3u){
    let t=features[y*p.dims.x+x];let before=t.y&255u;let now=t.x&255u;
    if(min(before,now)>=3u && max(before,now)<=252u){s+=vec3u(before,now,1u);}
  }}
  out[64u+3u*tile]=s.x;out[65u+3u*tile]=s.y;out[66u+3u*tile]=s.z;
}
fn median(v:ptr<function,array<f32,120>>,n:u32)->f32{
  for(var i=1u;i<n;i++){var j=i;let x=(*v)[i];while(j>0u && (*v)[j-1u]>x){(*v)[j]=(*v)[j-1u];j--;}(*v)[j]=x;}
  return ((*v)[n/2u]+(*v)[(n-1u)/2u])*0.5;
}
@compute @workgroup_size(1)
fn fit(){
  out[60]=0u;if(p.history==0u || p.dt<=0.){return;}
  var a:array<f32,16>;var b:array<f32,16>;var k=0u;
  for(var i=0u;i<16u;i++){let n=out[66u+3u*i];if(n>0u){a[k]=f32(out[64u+3u*i])/f32(n);b[k]=f32(out[65u+3u*i])/f32(n);k++;}}
  if(k<3u){return;}var v:array<f32,120>;var c=0u;
  for(var i=0u;i<k;i++){for(var j=0u;j<i;j++){if(abs(a[i]-a[j])>=4.){v[c]=(b[i]-b[j])/(a[i]-a[j]);c++;}}}
  var gain=1.;if(c>0u){gain=clamp(median(&v,c),0.25,4.);}
  for(var i=0u;i<k;i++){v[i]=b[i]-gain*a[i];}let bias=median(&v,k);
  for(var i=0u;i<k;i++){v[i]=abs(b[i]-a[i]);}let change=median(&v,k);
  out[60]=u32(change>=0.15 && change<=max(3.,p.dt*10.));writeF(61,gain);writeF(62,bias);
}

var<workgroup> hist:array<atomic<u32>,256>;
var<workgroup> partial:array<array<vec4f,5>,64>;
var<workgroup> operationEnabled:u32;
@compute @workgroup_size(64)
fn survey(@builtin(local_invocation_index) lane:u32){
  for(var k=lane;k<256u;k+=64u){atomicStore(&hist[k],0u);}workgroupBarrier();
  var counts=vec4f(0);var ratios=vec4f(0);var quadrants=vec4f(0);var support=vec4f(0);
  var weather=vec4f(0);let n=area();
  for(var i=lane;i<n;i+=64u){
    let at=inputIndex(i);let f=features[at];let cur=f.x&255u;let prev=f.y&255u;let past=f.z&255u;
    atomicAdd(&hist[cur],1u);let c=f32(cur);counts+=vec4f(c,f32(cur<55u),f32(cur>215u),0);
    let rgb=vec3u(rgba[at]&255u,(rgba[at]>>8u)&255u,(rgba[at]>>16u)&255u);
    let hi=max(rgb.r,max(rgb.g,rgb.b));let lo=min(rgb.r,min(rgb.g,rgb.b));
    let sat=f32(hi-lo)/f32(max(hi,1u));
    ratios.x+=sat;ratios.y+=f32(cur>=155u && sat<=0.48 && rgb.g>=135u);
    let q=u32(i%p.extent.x>=p.extent.x/2u)+2u*u32(i/p.extent.x>=p.extent.y/2u);
    quadrants[q]+=c;
    let raw=p.history!=0u && abs(i32(cur)-i32(prev))>=threshold(cur,prev);
    let lb=p.history!=0u && abs(i32(cur)-i32(past))>=threshold(cur,past);
    support+=vec4f(f32(raw),f32(lb),f32(raw&&abs(norm(f.x)-norm(f.y))>=192),f32(f.w&1u));
    ratios.z+=f32((f.w>>1u)&1u);
    let error=abs(c-clamp(f32(prev)*readF(61)+readF(62),0.,255.));
    weather.x+=error;weather.y+=f32(error>6.);
    atomicStore(&scratch[i],u32(raw)|(u32(lb)<<1u)|(f.w<<2u));
  }
  partial[lane][0]=counts;partial[lane][1]=ratios;partial[lane][2]=quadrants;
  partial[lane][3]=support;partial[lane][4]=weather;workgroupBarrier();
  for(var step=32u;step>0u;step/=2u){
    if(lane<step){for(var k=0u;k<5u;k++){partial[lane][k]+=partial[lane+step][k];}}workgroupBarrier();
  }
  if(lane!=0u){return;}
  counts=partial[0][0];ratios=partial[0][1];quadrants=partial[0][2];support=partial[0][3];weather=partial[0][4];
  let t=f32(n);let mean=counts.x/t;let dark=counts.y/t;let bright=counts.z/t;
  var sum=0u;var p25=0u;for(var k=0u;k<256u;k++){sum+=atomicLoad(&hist[k]);if(sum>=(n+3u)/4u){p25=k;break;}}
  let white=ratios.y/t;let dfg=ratios.z/t;
  let darkScene=p.night!=0u && (p.night==2u || mean<118. || (mean<135. && (dark>=0.15 || p25<56u)));
  let lb=darkScene && p.history!=0u && (support.x>0. || p.hasForeground!=0u);
  let rawActive=support.x>=max(1.,ceil(t*max(0.002,(0.08-0.00075*p.sensitivity)*select(1.,0.65,p.night!=0u))));
  let rescue=darkScene && (dfg>=0.035 || (support.x>0. && lb && support.y/t>=max(0.01,(0.022-0.00018*p.sensitivity)*0.85)));
  let weatherOnly=out[60]!=0u && weather.y==0. && weather.x<=2.*t;
  out[0]=u32(!weatherOnly && (rawActive||rescue));out[1]=u32(lb);out[2]=u32(weatherOnly);
  writeF(3,mean);writeF(4,f32(p25));writeF(5,dark);writeF(6,bright);writeF(7,white);
  writeF(8,ratios.x/t);writeF(9,support.x/t);writeF(10,dfg);
  let half=p.extent/2u;let other=p.extent-half;
  let qc=vec4u(half.x*half.y,other.x*half.y,half.x*other.y,other.x*other.y);
  for(var k=0u;k<4u;k++){writeF(11u+k,select(mean,quadrants[k]/f32(max(1u,qc[k])),qc[k]!=0u));}
  // The ZNCC step can be skipped only when a separate structural or foreground channel already qualifies.
  out[15]=u32(out[0]!=0u && p.history!=0u && n>=16u && support.z/t<max(0.0015,0.007-0.000055*p.sensitivity)
    && support.w/t<0.015 && dfg<0.012);
  let enhanced=p.night!=0u && (p.night==2u || mean<92. || (mean<128. && (dark>=0.12 || p25<56u || bright>=0.08)));
  let factor=clamp((105.-f32(p25))/85.,0.,1.);
  writeF(16,select(1.,floor((1.28+0.62*factor)*100.+0.5)/100.,enhanced));
  writeF(17,select(1.,floor((1.8+1.1*factor)*10.+0.5)/10.,enhanced));
}
@compute @workgroup_size(64)
fn illumination(@builtin(local_invocation_index) lane:u32){
  if(lane==0u){operationEnabled=out[15];}
  workgroupBarrier();
  if(workgroupUniformLoad(&operationEnabled)==0u){return;}
  var sums=vec4f(0);var other=vec4f(0);
  // Center each component near its mean before squaring, including near-uniform frames.
  let base=readF(3);
  for(var i=lane;i<area();i+=64u){
    let f=features[inputIndex(i)];let x=f32(f.x&255u)-base;let y=f32(f.y&255u)-base;
    sums+=vec4f(x,y,x*x,y*y);other+=vec4f(x*y,abs(x-y),0,0);
  }
  partial[lane][0]=sums;partial[lane][1]=other;workgroupBarrier();
  for(var s=32u;s>0u;s/=2u){if(lane<s){partial[lane][0]+=partial[lane+s][0];partial[lane][1]+=partial[lane+s][1];}workgroupBarrier();}
  if(lane==0u){let a=partial[0][0];let b=partial[0][1];let n=f32(area());
    let denom=sqrt(max(0.,a.z-a.x*a.x/n)*max(0.,a.w-a.y*a.y/n));
    let z=select(f32(b.y/n<5.),clamp((b.x-a.x*a.y/n)/max(denom,1.e-10),-1.,1.),denom>=0.001);
    if(z>0.96){out[0]=0u;}}
}
fn foreground(i:u32)->bool {let v=atomicLoad(&scratch[i]);return (v&13u)!=0u || (out[1]!=0u && (v&2u)!=0u);}
@compute @workgroup_size(128)
fn componentsInit(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;let n=area();if(i>=n){return;}let xy=vec2u(i%p.extent.x,i/p.extent.x);
  var activity=false;if(foreground(i)){var near=0u;
    for(var y=max(0,i32(xy.y)-1);y<=min(i32(p.extent.y)-1,i32(xy.y)+1);y++){
      for(var x=max(0,i32(xy.x)-1);x<=min(i32(p.extent.x)-1,i32(xy.x)+1);x++){near+=u32(foreground(u32(y)*p.extent.x+u32(x)));}}
    activity=near>=3u;}
  atomicStore(&scratch[n+i],select(0xffffffffu,i,activity));atomicStore(&scratch[2u*n+i],0u);
  atomicStore(&scratch[3u*n+i],p.extent.x);atomicStore(&scratch[4u*n+i],p.extent.y);
  atomicStore(&scratch[5u*n+i],0u);atomicStore(&scratch[6u*n+i],0u);
}
fn root(i:u32)->u32 {
  let n=area();var x=i;
  loop{let parent=atomicLoad(&scratch[n+x]);if(parent==x){break;}
    let grand=atomicLoad(&scratch[n+parent]);atomicMin(&scratch[n+x],grand);x=grand;}
  return x;
}
fn join(a:u32,b:u32){
  let n=area();if(atomicLoad(&scratch[n+b])==0xffffffffu){return;}
  loop{let ra=root(a);let rb=root(b);if(ra==rb){break;}
    let hi=max(ra,rb);let lo=min(ra,rb);
    let changed=atomicCompareExchangeWeak(&scratch[n+hi],hi,lo);if(changed.exchanged){break;}}
}
@compute @workgroup_size(128)
fn link(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;let n=area();if(i>=n||atomicLoad(&scratch[n+i])==0xffffffffu){return;}
  if(i%p.extent.x!=0u){join(i,i-1u);}if(i>=p.extent.x){join(i,i-p.extent.x);}
}
@compute @workgroup_size(128)
fn componentBoxes(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;let n=area();if(i>=n||atomicLoad(&scratch[n+i])==0xffffffffu){return;}
  let r=root(i);let x=i%p.extent.x;let y=i/p.extent.x;
  atomicAdd(&scratch[2u*n+r],1u);atomicMin(&scratch[3u*n+r],x);atomicMin(&scratch[4u*n+r],y);
  atomicMax(&scratch[5u*n+r],x+1u);atomicMax(&scratch[6u*n+r],y+1u);
}
@compute @workgroup_size(128)
fn compactBoxes(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;let n=area();if(i>=n){return;}let count=atomicLoad(&scratch[2u*n+i]);
  if(count<max(12u,(n+399u)/400u)){return;}
  let slot=128u+6u*atomicAdd(&scratch[7u*n],1u);
  out[slot]=count;out[slot+1u]=i;out[slot+2u]=atomicLoad(&scratch[3u*n+i]);out[slot+3u]=atomicLoad(&scratch[4u*n+i]);
  out[slot+4u]=atomicLoad(&scratch[5u*n+i]);out[slot+5u]=atomicLoad(&scratch[6u*n+i]);
}
fn earlier(a:u32,b:u32)->bool{return out[a]>out[b] || (out[a]==out[b] && out[a+1u]<out[b+1u]);}
fn sortBoxes(base:u32,n:u32){
  for(var i=1u;i<n;i++){var j=i;while(j>0u){let a=base+j*6u;let b=a-6u;
    if(!earlier(a,b)){break;}for(var k=0u;k<6u;k++){let t=out[a+k];out[a+k]=out[b+k];out[b+k]=t;}j--;}}
}
@compute @workgroup_size(1)
fn mergeBoxes(){
  let n=atomicLoad(&scratch[7u*area()]);sortBoxes(128u,n);
  let base=128u+6u*n;var m=0u;let pad=max(vec2u(2u),vec2u(floor(vec2f(p.extent)*0.03+0.5)));
  for(var i=0u;i<n;i++){let a=128u+6u*i;var absorbed=false;
    for(var j=0u;j<m;j++){let b=base+6u*j;
      if(out[a+2u]<=out[b+4u]+pad.x && out[a+4u]+pad.x>=out[b+2u] && out[a+3u]<=out[b+5u]+pad.y && out[a+5u]+pad.y>=out[b+3u]){
        out[b]+=out[a];out[b+2u]=min(out[b+2u],out[a+2u]);out[b+3u]=min(out[b+3u],out[a+3u]);
        out[b+4u]=max(out[b+4u],out[a+4u]);out[b+5u]=max(out[b+5u],out[a+5u]);absorbed=true;break;}}
    if(!absorbed){let b=base+6u*m;for(var k=0u;k<6u;k++){out[b+k]=out[a+k];}out[b+1u]=m;m++;}}
  sortBoxes(base,m);out[18]=min(6u,m);
  for(var i=0u;i<out[18];i++){for(var k=0u;k<4u;k++){out[20u+4u*i+k]=out[base+6u*i+2u+k];}}
}
