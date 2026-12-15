// Joined to roi-gate.wgsl to share its original colors, pixel history and thresholds.
// Each 64-lane workgroup owns one model candidate. No candidate can observe a
// partially measured neighbor: classification and occlusion verification are separate dispatches.
struct Candidate {
  box:vec4f, labels:vec4u, bounds:vec4u, scores:vec4f,
  magnitude:f32, matched:u32, keep:u32, exclusiveFlow:f32,
  colors:vec4u, shares:vec4f
}
@group(0) @binding(5) var<storage,read_write> hits:array<Candidate>;
@group(0) @binding(6) var<storage,read> field:array<vec2f>;
var<workgroup> countsByColor:array<atomic<u32>,12>;
var<workgroup> accum:array<array<vec4f,5>,64>;

fn colorBin(rgb:u32)->u32 {
  let r=f32(rgb&255u);let g=f32((rgb>>8u)&255u);let b=f32((rgb>>16u)&255u);
  let v=max(r,max(g,b));let d=v-min(r,min(g,b));let s=d/max(1.,v);
  if(v<42.){return 0u;}if(s<0.19){return select(2u,1u,v>=210.);}
  var hue=4.+(r-g)/d;if(v==r){hue=(g-b)/d;}else if(v==g){hue=2.+(b-r)/d;}
  let h=(hue*60.+360.)%360.;
  if(h>=310. || h<18.){return select(3u,10u,v>175. && s<0.6);}
  if(h<46.){return select(4u,11u,v<157.);}if(h<67.){return 5u;}
  if(h<164.){return 6u;}if(h<196.){return 7u;}if(h<258.){return 8u;}
  return select(9u,10u,h>286. && v>175. && s<0.63);
}
fn flags(f:vec4u)->vec3u {
  let c=f.x&255u;let b=f.y&255u;let a=f.z&255u;
  let raw=p.history!=0u && abs(i32(c)-i32(b))>=threshold(c,b);
  let dp=p.night!=0u && min(c,b)<72u;let dr=p.night!=0u && min(c,a)<72u;
  let prev=raw && abs(norm(f.x)-norm(f.y))>=select(192,144,dp);
  let t=baseThreshold();let old=abs(i32(c)-i32(a))>=select(t,max(6,(t*5+4)>>3u),dr)
    && abs(norm(f.x)-norm(f.z))>=select(192,144,dr);
  return vec3u(u32(raw),u32(prev),u32(old));
}
fn zncc(s:vec2f,sq:vec2f,cross:f32,sad:f32,count:f32)->f32 {
  let variance=max(vec2f(0.),sq-s*s/count);let den=sqrt(variance.x*variance.y);
  if(den<0.001){return f32(sad/count<5.);}
  return clamp((cross-s.x*s.y/count)/den,-1.,1.);
}
fn reduce(l:u32){
  workgroupBarrier();
  for(var step=32u;step>0u;step/=2u){
    if(l<step){for(var k=0u;k<5u;k++){accum[l][k]+=accum[l+step][k];}}
    workgroupBarrier();
  }
}
fn coords(box:vec4u,i:u32)->vec2u {
  let w=max(1u,box.z-box.x);return box.xy+vec2u(i%w,i/w);
}
fn frameAt(xy:vec2u)->u32 {let a=p.origin+xy;return a.y*p.dims.x+a.x;}
fn flowBounds(b:vec4u)->vec4u {
  let dims=max(vec2u(1u),p.dims/2u);let low=(p.origin+b.xy)/2u;
  let hi=min(dims,max(low+1u,(p.origin+b.zw+1u)/2u));return vec4u(low,hi);
}
fn boxArea(b:vec4u)->u32{return (b.z-b.x)*(b.w-b.y);}
@compute @workgroup_size(64)
fn candidates(@builtin(workgroup_id) gid:vec3u,@builtin(local_invocation_index) lane:u32){
  let index=gid.x;let hit=hits[index];let b=hit.bounds;let count=boxArea(b);
  if(lane<12u){atomicStore(&countsByColor[lane],0u);}workgroupBarrier();
  let center=p.extent;var raw=vec4f(0.);var sums=vec3f(0.);var squares=vec3f(0.);
  var cross=vec2f(0.);var sad=vec2f(0.);
  // Subtract one common reference before float reductions, including on nearly uniform patches.
  let pivot=features[frameAt(min(b.xy,p.extent-1u))];let offset=vec3f(pivot.xyz&vec3u(255u));
  for(var i=lane;i<count;i+=64u){
    let f=features[frameAt(coords(b,i))];let v=vec3f(f.xyz&vec3u(255u));let a=v-offset;
    let mask=flags(f);raw+=vec4f(vec3f(mask),0.);
    sums+=a;squares+=a*a;cross+=a.xx*a.yz;sad+=abs(v.xx-v.yz);
  }
  let wh=b.zw-b.xy;let margin=wh/10u;let step=max(vec2u(1u),(wh+47u)/48u);
  let samples=(wh-2u*margin+step-1u)/step;var total=0.;
  for(var i=lane;i<samples.x*samples.y;i+=64u){
    let xy=b.xy+margin+vec2u(i%samples.x,i/samples.x)*step;
    let at=frameAt(xy);let middle=all(abs(2*vec2i(xy)-vec2i(b.xy+b.zw))*2<vec2i(wh));
    let weight=1u+u32(middle)+flags(features[at]).x;
    atomicAdd(&countsByColor[colorBin(rgba[at])],weight);total+=f32(weight);
  }
  var speed=vec2f(0.);var flowCount=0.;
  if((p.pad&2u)!=0u){
    let fb=flowBounds(b);let fw=max(1u,p.dims.x/2u);
    for(var i=lane;i<boxArea(fb);i+=64u){let xy=coords(fb,i);speed+=field[xy.y*fw+xy.x];flowCount+=1.;}
  }
  accum[lane][0]=raw;accum[lane][1]=vec4f(sums,total);accum[lane][2]=vec4f(squares,0.);
  accum[lane][3]=vec4f(cross,sad);accum[lane][4]=vec4f(speed,flowCount,0.);reduce(lane);
  if(lane!=0u){return;}
  let a=accum[0][1];let sq=accum[0][2];let cs=accum[0][3];let n=f32(max(1u,count));let vel=accum[0][4];
  hits[index].scores=vec4f(accum[0][0].yz/n,
    zncc(a.xy,sq.xy,cs.x,cs.z,n),zncc(a.xz,sq.xz,cs.y,cs.w,n));
  hits[index].magnitude=select(-1.,length(vel.xy/max(1.,vel.z)),(p.pad&2u)!=0u);
  var colors=vec4u(0xffffffffu);var shares=vec4f(0.);var actualColors=0u;
  if(samples.x*samples.y>=9u){
    for(var i=0u;i<3u;i++){var best=0u;var value=0u;
      for(var j=0u;j<12u;j++){let v=atomicLoad(&countsByColor[j]);if(v>value){value=v;best=j;}}
      let share=f32(value)/max(1.,a.w);if(share<0.15){break;}
      colors[i]=best;shares[i]=share;actualColors|=1u<<best;atomicStore(&countsByColor[best],0u);
    }
  }
  hits[index].colors=colors;hits[index].shares=shares;
  hits[index].matched=u32(hit.labels.y!=0u && (hit.labels.z==0u || (actualColors&hit.labels.z)!=0u));
}

fn occludes(a:Candidate,b:Candidate)->bool {
  if(b.matched!=0u && b.labels.x==a.labels.x){return false;}
  let moving=b.scores.x>=0.015 || b.scores.y>=0.025 || b.scores.z<=0.85 || b.magnitude>=0.8;
  if(!moving || any(min(a.bounds.zw,b.bounds.zw)<=max(a.bounds.xy,b.bounds.xy))){return false;}
  return b.matched==0u || b.scores.x>a.scores.x*1.15
    || (a.magnitude>=0. && b.magnitude>=0. && b.magnitude>a.magnitude*1.35);
}
fn masked(candidate:u32,xy:vec2i)->bool {
  let a=hits[candidate];
  for(var j=0u;j<arrayLength(&hits);j++){if(j==candidate){continue;}let b=hits[j];
    if(all(xy>=vec2i(b.bounds.xy))&&all(xy<vec2i(b.bounds.zw))&&occludes(a,b)){return true;}}
  return false;
}
@compute @workgroup_size(64)
fn verifyTargets(@builtin(workgroup_id) gid:vec3u,@builtin(local_invocation_index) lane:u32){
  let index=gid.x;let a=hits[index];if(lane==0u){operationEnabled=a.matched;}
  workgroupBarrier();
  if(workgroupUniformLoad(&operationEnabled)==0u){return;}
  var occluded=false;for(var j=0u;j<arrayLength(&hits);j++){if(j!=index && occludes(a,hits[j])){occluded=true;break;}}
  let b=a.bounds;let count=boxArea(b);let areaF=f32(max(1u,count));
  var counts=vec4f(0.);var sum=vec4f(0.);var velocity=vec4f(0.);
  for(var i=lane;i<count;i+=64u){
    let xy=coords(b,i);if(occluded && masked(index,vec2i(xy))){continue;}
    let f=features[frameAt(xy)];let y=f.x&255u;let af=flags(f);counts+=vec4f(vec3f(af),f32(f.w&1u));
    sum+=vec4f(f32((f.w>>1u)&1u),f32(y),f32(y<60u),1.);
  }
  if(occluded && (p.pad&2u)!=0u){
    let fb=flowBounds(b);let fw=max(1u,p.dims.x/2u);
    for(var i=lane;i<boxArea(fb);i+=64u){
      let xy=coords(fb,i);if(!masked(index,vec2i(2u*xy)-vec2i(p.origin))){
        velocity+=vec4f(field[xy.y*fw+xy.x],1.,0.);}
    }
  }
  accum[lane][0]=counts;accum[lane][1]=sum;accum[lane][2]=velocity;
  accum[lane][3]=vec4f(0.);accum[lane][4]=vec4f(0.);reduce(lane);
  if(lane!=0u){return;}counts=accum[0][0];sum=accum[0][1];velocity=accum[0][2];
  let dark=p.night!=0u && sum.w>0. && (sum.y/sum.w<68. || sum.z/sum.w>=0.32);
  let dfg=sum.x/areaF;let sp=counts.y/areaF;let sr=counts.z/areaF;let zp=a.scores.z;let zr=a.scores.w;
  let fg=min(1.,(counts.w+select(0.,sum.x,dark))/areaF);let hasFg=p.hasForeground!=0u;
  let coh=select(a.magnitude,length(velocity.xy/max(1.,velocity.z)),occluded && a.magnitude>=0.);
  hits[index].exclusiveFlow=coh;
  let conditional=(p.pad&1u)!=0u;
  let acceptedLevel=select(2u,1u,a.box.x>=a.box.y);
  if(p.history==0u){hits[index].keep=select(0u,acceptedLevel,counts.x>=select(1.,max(2.,ceil(areaF*0.005)),conditional));return;}
  let hasDark=dark && (dfg>=0.06 || counts.z>=max(2.,ceil(areaF*0.015)));
  if(sum.w==0. || (counts.x<max(2.,ceil(areaF*0.005)) && !hasDark)){return;}
  var passed=false;
  if(occluded){
    passed=sp>=0.025 && counts.y>=4. && ((coh>=0.75 && (!hasFg || fg>=0.12)) ||
      (zp<=0.85 && (!hasFg || fg>=0.15)) || (zr<=0.72 && sr>=0.035 && (!hasFg || fg>=0.15)));
  }else{
    let moving=coh>=select(0.85,0.62,dark) && (!hasFg || fg>=select(0.12,0.07,dark))
      && (sp>=select(0.012,0.008,dark) || zp<=0.9 || dfg>=0.08);
    let structural=sp>=select(0.02,0.012,dark) && counts.y>=select(3.,2.,dark)
      && (zp<=select(0.88,0.91,dark) || zr<=0.75) && (!hasFg || fg>=0.06 || zp<=0.82);
    let appearance=zp<=0.8 && counts.x>=max(2.,ceil(areaF*0.01));
    let lookback=sr>=select(0.032,0.02,dark) && zr<=select(0.65,0.74,dark)
      && (counts.y>=2. || (dark && dfg>=0.08)) && (!hasFg || fg>=select(0.10,0.06,dark));
    let rescue=dark && !(zp>=0.92 && zr>=0.84 && coh<0.35) && ((dfg>=0.10 && (zr<=0.82 || sr>=0.018 || coh>=0.45))
      || (sr>=0.03 && zr<=0.78));
    let entry=!conditional && a.labels.w==0u && select(counts.x>=max(2.,ceil(areaF*0.01)),coh>=0.5 && (!hasFg || fg>=0.03),coh>=0.);
    passed=moving||structural||appearance||lookback||rescue||entry;
  }
  hits[index].keep=select(0u,acceptedLevel,passed);
}
