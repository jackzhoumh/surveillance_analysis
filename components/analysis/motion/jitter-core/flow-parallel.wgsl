// One group merges the sorted tile lists. Scores tie in original raster order.
var<workgroup> cornerScoreLocal: array<i32, 64>;
var<workgroup> cornerIndexLocal: array<i32, 64>;
var<workgroup> cornerChoice: vec2i;
var<workgroup> flowGeometry: vec4i;
var<workgroup> sumsLocal: array<vec4i, 64>;
var<workgroup> motionStep: vec3i;

fn parallelChooseCorners(lane: u32) {
  if (lane == 0) { flowGeometry = vec4i(m[IW],m[IH],m[REUSE_SAMPLE],0); }
  let geometry = workgroupUniformLoad(&flowGeometry);
  if (geometry.z != 0) { return; }
  let w=geometry.x;
  let grid=(w+7)/8;
  let tiles=grid*((geometry.y+7)/8);
  let sep=max(3,min(w,geometry.y)/10);
  let points=m[POINTS];
  var cutoff=1;
  var count=0;
  for (var k=0;k<32;k++) {
    var best=-1;
    var score=0;
    for (var tile=i32(lane);tile<tiles;tile+=64) {
      let table=m[TILES]+66*tile;
      var j=m[table+1];
      while (j<m[table]) {
        let p=m[table+2+j];
        let candidate=m[m[CORNER]+p];
        if (candidate<cutoff) { j=m[table]; break; }
        var separated=true;
        for (var a=0;a<k;a++) {
          let q=m[points+1+a];
          let d=vec2i(p%w-q%w,p/w-q/w);
          if (dot(d,d)<sep*sep) {separated=false;break;}
        }
        if (separated) {
          if (candidate>score || (candidate==score && p<best)) {score=candidate;best=p;}
          break;
        }
        j++;
      }
      m[table+1]=j;
    }
    cornerScoreLocal[lane]=score;cornerIndexLocal[lane]=best;
    workgroupBarrier();
    for(var stride=32u;stride>0u;stride>>=1u) {
      if(lane<stride) {
        let scoreB=cornerScoreLocal[lane+stride];let indexB=cornerIndexLocal[lane+stride];
        if(scoreB>cornerScoreLocal[lane] || (scoreB==cornerScoreLocal[lane] && indexB<cornerIndexLocal[lane])) {
          cornerScoreLocal[lane]=scoreB;cornerIndexLocal[lane]=indexB;
        }
      }
      workgroupBarrier();
    }
    if(lane==0) {
      cornerChoice=vec2i(cornerIndexLocal[0],cornerScoreLocal[0]);
      if(cornerChoice.x>=0) {
        let tile=((cornerChoice.x/w)/8)*grid+(cornerChoice.x%w)/8;
        m[points+1+k]=cornerChoice.x;
        m[m[TILES]+66*tile+1]++;
      }
    }
    storageBarrier();
    let selected=workgroupUniformLoad(&cornerChoice);
    if(selected.x<0){break;}
    if(k==0){cutoff=max(1,(selected.y*3+99)/100);}
    count++;
  }
  if(lane==0){m[points]=count;}
}

// Integer addition is associative for these bounded patch sums. Keep each point's
// template in lane registers and reduce its 7x7..15x15 window cooperatively.
fn sumPatch(lane:u32, value:vec4i)->vec4i {
  sumsLocal[lane]=value;workgroupBarrier();
  for(var stride=32u;stride>0u;stride>>=1u) {
    if(lane<stride){sumsLocal[lane]+=sumsLocal[lane+stride];}
    workgroupBarrier();
  }
  return workgroupUniformLoad(&sumsLocal[0]);
}

fn parallelTrack(lane:u32, width:i32,height:i32, base0:i32,base1:i32, point:vec2i)->vec2i {
  var delta=vec2i(0);
  let rad=clamp((min(width,height)/3)/2,3,7);
  let side=2*rad+1;
  for(var level=2;level>=0;level--) {
    let w=levelSize(width,level);let h=levelSize(height,level);
    if(w<7 || h<7){continue;}
    delta*=2;
    let src=levelBase(base0,level);let dst=levelBase(base1,level);
    let centre=point>>vec2u(u32(level));
    var templ:array<vec3i,4>;
    var tensor=vec4i(0);
    for(var i=i32(lane);i<side*side;i+=64) {
      let pos=centre+vec2i(i%side-rad,i/side-rad)*PX;
      let gx=(bilinear(src,pos.x+PX,pos.y,w,h)-bilinear(src,pos.x-PX,pos.y,w,h))/2;
      let gy=(bilinear(src,pos.x,pos.y+PX,w,h)-bilinear(src,pos.x,pos.y-PX,w,h))/2;
      templ[i/64]=vec3i(bilinear(src,pos.x,pos.y,w,h),gx,gy);
      tensor+=vec4i(gx*gx,gx*gy,gy*gy,0);
    }
    let normal=sumPatch(lane,tensor);
    for(var iteration=0;iteration<12;iteration++) {
      var rhs=vec2i(0);
      for(var i=i32(lane);i<side*side;i+=64) {
        let pos=centre+delta+vec2i(i%side-rad,i/side-rad)*PX;
        let sample=templ[i/64];
        rhs+=(sample.x-bilinear(dst,pos.x,pos.y,w,h))*sample.yz;
      }
      let err=sumPatch(lane,vec4i(rhs,0,0)).xy;
      if(lane==0) {
        let largest=max(max(normal.x,normal.z),max(abs(err.x),abs(err.y)));
        let sh=u32(max(0,18-i32(countLeadingZeros(u32(largest)))));
        let a=normal.x>>sh;let b=normal.y>>sh;let c=normal.z>>sh;
        let ex=err.x>>sh;let ey=err.y>>sh;
        let det=a*c-b*b;
        if(det<=1){motionStep=vec3i(0,0,select(1,2,level==0));}
        else {
          let ux=clamp(quotient(ex*c-ey*b,det,8),-3*PX,3*PX);
          let uy=clamp(quotient(ey*a-ex*b,det,8),-3*PX,3*PX);
          motionStep=vec3i(ux,uy,i32(abs(ux)+abs(uy)<=8));
        }
      }
      let step=workgroupUniformLoad(&motionStep);
      if(step.z==2){return vec2i(999999);}
      delta+=step.xy;
      if(step.z==1){break;}
    }
  }
  return delta;
}

fn parallelTrackPoint(k:i32,lane:u32) {
  if(lane==0) {flowGeometry=vec4i(m[IW],m[IH],m[REUSE_SAMPLE],m[m[POINTS]]);}
  let g=workgroupUniformLoad(&flowGeometry);
  if(g.z!=0){return;}
  if(lane==0){m[m[FLOW]+k]=-1;}
  if(k>=g.w || g.w<4){return;}
  let index=m[m[POINTS]+1+k];
  let pos=vec2i((index%g.x)*PX,(index/g.x)*PX);
  let f=parallelTrack(lane,g.x,g.y,m[PYR_P],m[PYR_C],pos);
  if(lane==0){cornerChoice=f;}
  let forward=workgroupUniformLoad(&cornerChoice);
  if(forward.x==999999){return;}
  let b=parallelTrack(lane,g.x,g.y,m[PYR_C],m[PYR_P],pos+forward);
  if(lane==0 && b.x!=999999 && hypotPx(forward.x+b.x,forward.y+b.y)<=320){
    m[m[FLOW]+k]=hypotPx(nativeX(forward.x),nativeY(forward.y));
  }
}
