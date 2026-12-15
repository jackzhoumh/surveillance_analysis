// Source notices are distributed in third_party/opencv/MOTION-NOTICES.txt.
// Farneback polynomial expansion, warped normal equations and an 11x11 box
// solver after OpenCV 5.1 video/src/optflowgf.cpp.
struct Params {
  original:vec2u,small:vec2u,level:vec2u,coarse:vec2u,
  image:u32,tmp:u32,filtered:u32,scaled:u32,vertical:u32,poly:u32,flow:u32,previous:u32,
  matrix:u32,box:u32,rad:u32,padding:u32
}
@group(0) @binding(0) var<uniform> p:Params;
@group(0) @binding(1) var<storage,read> inputLuma:array<u32>;
@group(0) @binding(2) var<storage,read_write> a:array<f32>;
@group(0) @binding(3) var<storage,read> weights:array<f32>;
fn cell(pos:vec2i,sz:vec2u)->u32 {
  let q=vec2u(clamp(pos,vec2i(0),vec2i(sz)-1));return q.x+q.y*sz.x;
}
fn position(i:u32,sz:vec2u)->vec2i{return vec2i(i32(i%sz.x),i32(i/sz.x));}
fn read2(base:u32,i:u32)->vec2f{return vec2f(a[base+2u*i],a[base+2u*i+1u]);}
fn put2(base:u32,i:u32,v:vec2f){a[base+2u*i]=v.x;a[base+2u*i+1u]=v.y;}
fn linear2(base:u32,pos:vec2f,sz:vec2u)->vec2f {
  let lo=vec2i(floor(pos));let f=fract(pos);
  return mix(mix(read2(base,cell(lo,sz)),read2(base,cell(lo+vec2i(1,0),sz)),f.x),
             mix(read2(base,cell(lo+vec2i(0,1),sz)),read2(base,cell(lo+vec2i(1,1),sz)),f.x),f.y);
}
@compute @workgroup_size(128) fn area(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=p.small.x*p.small.y){return;}
  let ratio=vec2f(p.original)/vec2f(p.small);
  let lo=vec2f(position(i,p.small))*ratio;let hi=lo+ratio;var sum=vec2f(0);
  for(var y=i32(floor(lo.y));y<i32(ceil(hi.y));y++){for(var x=i32(floor(lo.x));x<i32(ceil(hi.x));x++){
    let v=inputLuma[cell(vec2i(x,y),p.original)];
    let f=max(vec2f(0),min(hi,vec2f(f32(x+1),f32(y+1)))-max(lo,vec2f(f32(x),f32(y))));
    sum+=vec2f(f32(v&255u),f32((v>>8u)&255u))*f.x*f.y;
  }}
  put2(p.image,i,floor(sum/(ratio.x*ratio.y)+.5));
}
fn reflect(value:i32,n:i32)->i32{let t=abs(value);return select(t,max(0,2*n-2-t),t>=n);}
fn blur(i:u32,horizontal:bool){
  if(i>=p.small.x*p.small.y){return;} let q=position(i,p.small);var sum=vec2f(0);
  for(var j=-i32(p.rad);j<=i32(p.rad);j++){
    let v=q+select(vec2i(0,j),vec2i(j,0),horizontal);
    let ij=cell(vec2i(reflect(v.x,i32(p.small.x)),reflect(v.y,i32(p.small.y))),p.small);
    sum+=weights[10u+u32(abs(j))]*read2(select(p.tmp,p.image,horizontal),ij);
  }
  put2(select(p.filtered,p.tmp,horizontal),i,sum);
}
@compute @workgroup_size(128) fn blurX(@builtin(global_invocation_id) id:vec3u){blur(id.x,true);}
@compute @workgroup_size(128) fn blurY(@builtin(global_invocation_id) id:vec3u){blur(id.x,false);}
@compute @workgroup_size(128) fn resizeLevel(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=p.level.x*p.level.y){return;}let q=vec2f(position(i,p.level))+.5;
  put2(p.scaled,i,linear2(p.filtered,q*vec2f(p.small)/vec2f(p.level)-.5,p.small));
  var flow=vec2f(0);if(p.coarse.x>0u){flow=2.*linear2(p.previous,q*vec2f(p.coarse)/vec2f(p.level)-.5,p.coarse);}
  put2(p.flow,i,flow);
}
@compute @workgroup_size(128) fn expansionY(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=p.level.x*p.level.y){return;}let q=position(i,p.level);
  var base=read2(p.scaled,i)*weights[0];var y=vec2f(0);var yy=vec2f(0);
  for(var k=1;k<=5;k++){
    let l=read2(p.scaled,cell(q-vec2i(0,k),p.level));let r=read2(p.scaled,cell(q+vec2i(0,k),p.level));
    let g=weights[u32(k)];base+=g*(r+l);y+=(g*f32(k))*(r-l);yy+=(g*f32(k*k))*(r+l);
  }
  put2(p.vertical,3u*i,base);put2(p.vertical,3u*i+1u,y);put2(p.vertical,3u*i+2u,yy);
}
@compute @workgroup_size(128) fn expansionX(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=p.level.x*p.level.y){return;}let q=position(i,p.level);
  var b1=read2(p.vertical,3u*i)*weights[0];var b2=vec2f(0);var b3=read2(p.vertical,3u*i+1u)*weights[0];
  var b4=vec2f(0);var b5=read2(p.vertical,3u*i+2u)*weights[0];var b6=vec2f(0);
  for(var k=1;k<=5;k++){
    let l=3u*cell(q-vec2i(k,0),p.level);let r=3u*cell(q+vec2i(k,0),p.level);
    let g=weights[u32(k)];let gx=g*f32(k);let gxx=g*f32(k*k);
    let v=read2(p.vertical,r)+read2(p.vertical,l);
    b1+=v*g;b4+=v*gxx;b2+=(read2(p.vertical,r)-read2(p.vertical,l))*gx;
    b3+=(read2(p.vertical,r+1u)+read2(p.vertical,l+1u))*g;
    b6+=(read2(p.vertical,r+1u)-read2(p.vertical,l+1u))*gx;
    b5+=(read2(p.vertical,r+2u)+read2(p.vertical,l+2u))*g;
  }
  put2(p.poly,5u*i,b3*weights[6]);put2(p.poly,5u*i+1u,b2*weights[6]);
  put2(p.poly,5u*i+2u,b1*weights[7]+b5*weights[8]);
  put2(p.poly,5u*i+3u,b1*weights[7]+b4*weights[8]);put2(p.poly,5u*i+4u,b6*weights[9]);
}
fn border(d:i32)->f32{if(d<2){return .14;}if(d<5){return .4472;}return 1.;}
@compute @workgroup_size(128) fn equations(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=p.level.x*p.level.y){return;}let q=position(i,p.level);
  let flow=read2(p.flow,i);let hit=vec2f(q)+flow;let lo=vec2i(floor(hit));let f=fract(hit);
  var r:array<f32,5>;var old:array<f32,5>;
  for(var j=0u;j<5u;j++){old[j]=read2(p.poly,5u*i+j).x;}
  if(all(lo>=vec2i(0)) && all(lo<vec2i(p.level)-1)) {
    for(var j=0u;j<5u;j++) {
      let a0=read2(p.poly,5u*cell(lo,p.level)+j).y;
      let a1=read2(p.poly,5u*cell(lo+vec2i(1,0),p.level)+j).y;
      let a2=read2(p.poly,5u*cell(lo+vec2i(0,1),p.level)+j).y;
      let a3=read2(p.poly,5u*cell(lo+vec2i(1,1),p.level)+j).y;
      r[j]=mix(mix(a0,a1,f.x),mix(a2,a3,f.x),f.y);
    }
    r[2]=.5*(old[2]+r[2]);r[3]=.5*(old[3]+r[3]);r[4]=.25*(old[4]+r[4]);
  }else{r[2]=old[2];r[3]=old[3];r[4]=old[4]*.5;}
  r[0]=.5*(old[0]-r[0])+r[2]*flow.y+r[4]*flow.x;
  r[1]=.5*(old[1]-r[1])+r[4]*flow.y+r[3]*flow.x;
  let scale=border(q.x)*border(i32(p.level.x)-q.x-1)*border(q.y)*border(i32(p.level.y)-q.y-1);
  for(var j=0u;j<5u;j++){r[j]*=scale;}
  let o=p.matrix+5u*i;
  a[o]=r[2]*r[2]+r[4]*r[4];a[o+1u]=(r[2]+r[3])*r[4];a[o+2u]=r[3]*r[3]+r[4]*r[4];
  a[o+3u]=r[2]*r[0]+r[4]*r[1];a[o+4u]=r[4]*r[0]+r[3]*r[1];
}
@compute @workgroup_size(128) fn boxX(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=p.level.x*p.level.y){return;}let q=position(i,p.level);
  for(var j=0u;j<5u;j++){var sum=0.;for(var k=-5;k<=5;k++){sum+=a[p.matrix+5u*cell(q+vec2i(k,0),p.level)+j];}
    a[p.box+5u*i+j]=sum;}
}
@compute @workgroup_size(128) fn solve(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=p.level.x*p.level.y){return;}let q=position(i,p.level);var g:array<f32,5>;
  for(var j=0u;j<5u;j++){var sum=0.;for(var k=-5;k<=5;k++){sum+=a[p.box+5u*cell(q+vec2i(0,k),p.level)+j];}g[j]=sum/121.;}
  let det=g[0]*g[2]-g[1]*g[1]+.001;
  put2(p.flow,i,vec2f(g[0]*g[4]-g[1]*g[3],g[2]*g[3]-g[1]*g[4])/det);
}
@compute @workgroup_size(128) fn preserveFlow(@builtin(global_invocation_id) id:vec3u){
  if(id.x<p.level.x*p.level.y){put2(p.previous,id.x,read2(p.flow,id.x));}
}
