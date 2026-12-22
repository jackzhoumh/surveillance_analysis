// Whole seconds and remaining microseconds preserve subframe comparisons late in long files.
fn secondsBetween(a:vec2u,b:vec2u)->f32 {
  let whole=i32(a.x)-i32(b.x);
  if(abs(whole)>2000){return f32(whole)+f32(i32(a.y)-i32(b.y))*0.000001;}
  return f32(whole*1000000+i32(a.y)-i32(b.y))/1000000.;
}
fn boxIoU(a:vec4f,b:vec4f)->f32 {
  let sides=max(vec2f(0.),min(a.xy+a.zw,b.xy+b.zw)-max(a.xy,b.xy));
  let overlap=sides.x*sides.y;
  return overlap/max(1.e-12,a.z*a.w+b.z*b.w-overlap);
}
