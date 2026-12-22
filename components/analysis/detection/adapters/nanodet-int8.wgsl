// Kernels for the fixed 416x416 NanoDet-Plus INT8 ONNX graph. The original weight
// and bias bytes are bound unchanged. All activations use NCHW and signed INT8
// arithmetic except the graph's explicit FP32 input/output and pooling tensors.
struct Config {v:array<vec4u,6>}
@group(0) @binding(0) var<uniform> cfg:Config;
@group(0) @binding(1) var<storage,read_write> arena:array<u32>;
@group(0) @binding(2) var<storage,read> model:array<u32>;
fn param(i:u32)->u32{return cfg.v[i/4u][i%4u];}
fn scale(i:u32)->f32{return bitcast<f32>(param(i));}
fn value(base:u32,i:u32)->i32{return bitcast<i32>(arena[base+i]);}
fn weight(addr:u32)->i32{return bitcast<i32>(((model[addr/4u]>>((addr%4u)*8u))&255u)<<24u)>>24u;}
fn bias(addr:u32)->i32 {
  let shift=(addr%4u)*8u;let lo=model[addr/4u];
  if(shift==0u){return bitcast<i32>(lo);}return bitcast<i32>((lo>>shift)|(model[addr/4u+1u]<<(32u-shift)));
}
fn even(x:f32)->i32 {
  let lo=floor(x);let frac=x-lo;let base=i32(lo);
  return base+i32(frac>.5 || (frac==.5 && (base&1)!=0));
}
fn pack(v:f32,zero:i32)->u32{return bitcast<u32>(clamp(even(v)+zero,-128,127));}
fn finish(i:u32,sum:i32){arena[param(2)+i]=pack(f32(sum)*scale(18),bitcast<i32>(param(17)));}
@compute @workgroup_size(128)
fn pointwise(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=param(0)){return;}let plane=param(4)*param(5);let c=i/plane;let pos=i%plane;
  let cin=param(6);let w=param(14)+c*cin;let zx=bitcast<i32>(param(16));
  var sum=bias(param(15)+4u*c);
  for(var k=0u;k<cin;k++){sum+=(value(param(1),k*plane+pos)-zx)*weight(w+k);}
  finish(i,sum);
}
@compute @workgroup_size(128)
fn depthwise(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=param(0)){return;}
  let iw=param(4);let ih=param(5);let ow=param(7);let oh=param(8);let c=i/(ow*oh);
  let spatial=vec2i(vec2u(i%ow,(i/ow)%oh))*i32(param(11))-i32(param(12));let k=param(10);
  let zx=bitcast<i32>(param(16));var sum=bias(param(15)+4u*c);let wb=param(14)+c*k*k;
  for(var y=0u;y<k;y++){for(var x=0u;x<k;x++){let q=spatial+vec2i(vec2u(x,y));
    if(all(q>=vec2i(0))&&all(q<vec2i(vec2u(iw,ih)))){sum+=(value(param(1),c*iw*ih+u32(q.y)*iw+u32(q.x))-zx)*weight(wb+y*k+x);}}}
  finish(i,sum);
}
@compute @workgroup_size(128)
fn convolution(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=param(0)){return;}
  let iw=param(4);let ih=param(5);let ow=param(7);let oh=param(8);let c=i/(ow*oh);
  let spatial=vec2i(vec2u(i%ow,(i/ow)%oh))*i32(param(11))-i32(param(12));let k=param(10);let cin=param(6);
  let zx=bitcast<i32>(param(16));var sum=bias(param(15)+4u*c);
  for(var ch=0u;ch<cin;ch++){let wb=param(14)+(c*cin+ch)*k*k;
    for(var y=0u;y<k;y++){for(var x=0u;x<k;x++){let q=spatial+vec2i(vec2u(x,y));
      if(all(q>=vec2i(0))&&all(q<vec2i(vec2u(iw,ih)))){sum+=(value(param(1),ch*iw*ih+u32(q.y)*iw+u32(q.x))-zx)*weight(wb+y*k+x);}}}}
  finish(i,sum);
}
@compute @workgroup_size(128)
fn maxPool(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=param(0)){return;}
  let iw=param(4);let ih=param(5);let ow=param(7);let oh=param(8);let c=i/(ow*oh);
  let spatial=vec2i(vec2u(i%ow,(i/ow)%oh))*i32(param(11))-i32(param(12));let k=param(10);
  var highest=-1.e30;
  for(var y=0u;y<k;y++){for(var x=0u;x<k;x++){let q=spatial+vec2i(vec2u(x,y));if(all(q>=vec2i(0))&&all(q<vec2i(vec2u(iw,ih)))){
    highest=max(highest,bitcast<f32>(arena[param(1)+c*iw*ih+u32(q.y)*iw+u32(q.x)]));}}}
  arena[param(2)+i]=bitcast<u32>(highest);
}
@compute @workgroup_size(128)
fn quantize(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i<param(0)){arena[param(2)+i]=pack(bitcast<f32>(arena[param(1)+i])/scale(4),i32(scale(5)));}
}
@compute @workgroup_size(128)
fn dequantize(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i<param(0)){arena[param(2)+i]=bitcast<u32>((f32(value(param(1),i))-scale(5))*scale(4));}
}
fn realInput(i:u32)->f32{return (f32(value(param(1),i))-scale(5))*scale(4);}
@compute @workgroup_size(128)
fn leaky(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i<param(0)){let v=realInput(i);arena[param(2)+i]=pack(select(v*scale(8),v,v>=0.)/scale(6),i32(scale(7)));}
}
@compute @workgroup_size(128)
fn sigmoid(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i<param(0)){let v=realInput(i);arena[param(2)+i]=pack(1./(1.+exp(-v))/scale(6),i32(scale(7)));}
}
@compute @workgroup_size(128)
fn addQuantized(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i<param(0)){
    let a=realInput(i);let b=(f32(value(param(3),i))-scale(7))*scale(6);
    arena[param(2)+i]=pack((a+b)/scale(8),i32(scale(9)));
  }
}
@compute @workgroup_size(128)
fn concat(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=param(0)){return;}let first=param(4);
  var real=0.;if(i<first){real=(f32(value(param(1),i))-scale(6))*scale(5);}
  else{real=(f32(value(param(3),i-first))-scale(8))*scale(7);}
  arena[param(2)+i]=pack(real/scale(9),i32(scale(10)));
}
@compute @workgroup_size(128)
fn transpose(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=param(0)){return;}let a=param(4);let b=param(5);let block=param(6);let inner=i/block;
  let original=((inner%a)*b+inner/a)*block+i%block;arena[param(2)+i]=arena[param(1)+original];
}
@compute @workgroup_size(128)
fn resize(@builtin(global_invocation_id) id:vec3u){
  let i=id.x;if(i>=param(0)){return;}
  let iw=param(4);let ih=param(5);let ow=param(6);let oh=param(7);let ch=i/(ow*oh);
  let pos=vec2f(vec2u(i%ow,(i/ow)%oh));
  let xy=clamp((pos+.5)*vec2f(scale(8),scale(9))-.5,vec2f(0),vec2f(vec2u(iw-1u,ih-1u)));
  let low=vec2u(floor(xy));let high=min(low+1u,vec2u(iw-1u,ih-1u));let r=fract(xy);let a=param(1)+ch*iw*ih;
  let v=(1.-r.x)*(1.-r.y)*f32(value(a,low.y*iw+low.x))+r.x*(1.-r.y)*f32(value(a,low.y*iw+high.x))
    +(1.-r.x)*r.y*f32(value(a,high.y*iw+low.x))+r.x*r.y*f32(value(a,high.y*iw+high.x));
  arena[param(2)+i]=bitcast<u32>(i32(v));
}
