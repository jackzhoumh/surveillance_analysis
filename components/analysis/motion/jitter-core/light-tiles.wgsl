// Each group owns one of the 16 background tiles. Sum the four integer
// moments per channel before dividing, matching the native Q8 exposure fit.
var<workgroup> moments: array<array<vec4i,64>,4>;
var<workgroup> tileFlags: array<vec2i,64>;
fn parallelLightTile(t:i32,lane:u32) {
  let w=m[W];let h=m[H];
  let origin=vec2i((t%4)*w/4,(t/4)*h/4);
  let extent=vec2i((t%4+1)*w/4,(t/4+1)*h/4)-origin;
  var sums:array<vec4i,4>;
  var same=1;var delta=0;
  for(var i=i32(lane);i<extent.x*extent.y;i+=64) {
    let pos=origin+vec2i(i%extent.x,i/extent.x);
    let j=pos.y*w+pos.x;
    let curr=m[m[CUR]+j];let prev=m[m[PREV]+j];let reference=m[m[REF]+j];
    same &= i32(curr==prev);
    for(var c=0;c<3;c++) {
      let v=vec3i(colorPlane(curr,c),colorPlane(prev,c),colorPlane(reference,c));
      delta=max(delta,abs(v.x-v.z));
      if(all(v>=vec3i(3)) && all(v<=vec3i(252))) {
        let contribution=vec4i(1,v);
        if(!inner(pos.x,pos.y)){sums[c]+=contribution;}
        if(c==0){sums[3]+=contribution;}
      }
    }
  }
  for(var k=0;k<4;k++){moments[k][lane]=sums[k];}
  tileFlags[lane]=vec2i(same,delta);
  workgroupBarrier();
  for(var stride=32u;stride>0u;stride>>=1u) {
    if(lane<stride) {
      for(var k=0;k<4;k++){moments[k][lane]+=moments[k][lane+stride];}
      let f=tileFlags[lane+stride];tileFlags[lane]=vec2i(tileFlags[lane].x & f.x,max(tileFlags[lane].y,f.y));
    }
    workgroupBarrier();
  }
  if(lane<3) {
    let c=i32(lane);let base=lightTile(t,c);
    for(var off=0;off<8;off+=4) {
      var v=moments[c][0];
      if(off==4){v=select(vec4i(0),moments[3][0],c==0);}
      m[base+off]=v.x;
      let means=v.yzw/max(1,v.x);
      m[base+off+1]=means.x;m[base+off+2]=means.y;m[base+off+3]=means.z;
    }
  }
  if(lane==0){
    m[m[LIGHT_TILES]+384+t]=tileFlags[0].x;
    m[m[LIGHT_TILES]+400+t]=tileFlags[0].y;
  }
}
