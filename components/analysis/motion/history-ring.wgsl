// Luma, contrast, the lookback reference and morphological masks stay in device memory.
@group(0) @binding(0) var<storage,read> current:array<u32>;
@group(0) @binding(1) var<storage,read> previous:array<u32>;
@group(0) @binding(2) var<storage,read> past:array<u32>;
@group(0) @binding(3) var<storage,read> mask:array<u32>;
@group(0) @binding(4) var<storage,read_write> data:array<vec4u>;
@group(0) @binding(5) var<storage,read_write> flowInput:array<u32>;
@compute @workgroup_size(128)
fn history(@builtin(global_invocation_id) id:vec3u) {
  let i=id.x;
  if(i<arrayLength(&current)){
    data[i]=vec4u(current[i],previous[i],past[i],mask[i]);
    flowInput[i]=(previous[i]&255u)|((current[i]&255u)<<8u);
  }
}
