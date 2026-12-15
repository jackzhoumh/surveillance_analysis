// The two separable box sums are exact integers for the 9 by 9 window.
// The stored low byte is luma, the upper half is signed Q8 local contrast.
struct Size { width: u32, height: u32, dark: u32, padding: u32 }
@group(0) @binding(0) var<uniform> size: Size;
@group(0) @binding(1) var<storage, read> rgba: array<u32>;
@group(0) @binding(2) var<storage, read_write> sums: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> features: array<u32>;

fn luma(rgb: u32) -> u32 {
  return (77u*(rgb&255u) + 150u*((rgb>>8u)&255u) + 29u*((rgb>>16u)&255u))>>8u;
}

@compute @workgroup_size(128)
fn horizontal(@builtin(global_invocation_id) id: vec3u) {
  let i=id.x;
  if (i>=size.width*size.height) { return; }
  let x=i%size.width;
  let left=u32(max(0,i32(x)-4));
  let right=min(size.width,x+5u);
  var s=vec2u(0u);
  for(var j=left;j<right;j++) {
    let v=luma(rgba[i-x+j]);
    s+=vec2u(v,v*v);
  }
  sums[i]=s;
}

@compute @workgroup_size(128)
fn vertical(@builtin(global_invocation_id) id: vec3u) {
  let i=id.x;
  if (i>=size.width*size.height) { return; }
  let x=i%size.width;
  let y=i/size.width;
  let top=u32(max(0,i32(y)-4));
  let end=min(size.height,y+5u);
  let count=(end-top)*(min(size.width,x+5u)-u32(max(0,i32(x)-4)));
  var s=vec2u(0u);
  for(var j=top;j<end;j++) { s+=sums[j*size.width+x]; }
  let v=luma(rgba[i]);
  let mean=f32(s.x)/f32(count);
  let contrastFloor=select(16.0,clamp(mean*0.22,6.0,16.0),size.dark!=0u);
  let numerator=(i32(v*count)-i32(s.x))*256;
  let denominator=sqrt(f32(s.y*count-s.x*s.x))+f32(count)*contrastFloor;
  let norm=i32(clamp(floor(f32(numerator)/denominator+0.5),-32767.0,32767.0));
  features[i]=v|(u32(norm)<<16u);
}
