// Source notices are distributed in third_party/opencv/MOTION-NOTICES.txt.
// Per-pixel MOG2 update and shadow test after OpenCV 5.1.
struct Params {w:u32,h:u32,alpha:f32,threshold:f32}
struct Gaussian {mean:vec3f,weight:f32,variance:f32}
@group(0) @binding(0) var<uniform> p:Params;
@group(0) @binding(1) var<storage,read> pixels:array<u32>;
@group(0) @binding(2) var<storage,read_write> mixtures:array<Gaussian>;
@group(0) @binding(3) var<storage,read_write> modes:array<u32>;
@group(0) @binding(4) var<storage,read_write> mask:array<u32>;
@group(0) @binding(5) var<storage,read_write> scratch:array<u32>;

@compute @workgroup_size(128)
fn update(@builtin(global_invocation_id) id:vec3u) {
  let i=id.x;
  if(i>=p.w*p.h){return;}
  let pixel=pixels[i];
  let c=vec3f(f32(pixel&255u),f32((pixel>>8u)&255u),f32((pixel>>16u)&255u));
  let decay=1.-p.alpha;let prune=p.alpha*.05;
  var n=i32(modes[i]);var total=0.;var background=false;var fit=false;
  var g:array<Gaussian,5>;
  for(var j=0;j<n;j++){g[j]=mixtures[5u*i+u32(j)];}
  for(var j=0;j<n;j++) {
    var w=decay*g[j].weight-prune;
    var k=j;
    if(!fit) {
      let delta=g[j].mean-c;let dist=dot(delta,delta);
      if(total<.9 && dist<p.threshold*g[j].variance){background=true;}
      if(dist<9.*g[j].variance) {
        fit=true;w+=p.alpha;
        let gain=p.alpha/w;
        var component=g[j];
        component.mean-=gain*delta;
        component.variance=clamp(component.variance+gain*(dist-component.variance),4.,75.);
        while(k>0 && w>=g[k-1].weight){g[k]=g[k-1];k--;}
        g[k]=component;
      }
    }
    if(w<prune){w=0.;n--;}
    g[k].weight=w;total+=w;
  }
  let inverse=select(0.,1./total,abs(total)>1.1920929e-7);
  for(var j=0;j<n;j++){g[j].weight*=inverse;}
  if(!fit && p.alpha>0.) {
    var j=min(n,4);n=min(n+1,5);
    let w=select(p.alpha,1.,n==1);
    for(var k=0;k<n-1;k++){g[k].weight*=decay;}
    while(j>0 && p.alpha>=g[j-1].weight){g[j]=g[j-1];j--;}
    g[j]=Gaussian(c,w,15.);
  }
  modes[i]=u32(n);
  for(var j=0;j<n;j++){mixtures[5u*i+u32(j)]=g[j];}
  var shadow=false;total=0.;
  if(!background){
    for(var j=0;j<n;j++){
      let mean=g[j].mean;let norm=dot(mean,mean);if(norm==0.){break;}
      let product=dot(c,mean);
      if(product<=norm && product>=.55*norm){
        let scale=product/norm;let err=scale*mean-c;
        if(dot(err,err)<p.threshold*g[j].variance*scale*scale){shadow=true;break;}
      }
      total+=g[j].weight;if(total>.9){break;}
    }
  }
  let y=(77u*(pixel&255u)+150u*((pixel>>8u)&255u)+29u*((pixel>>16u)&255u))>>8u;
  mask[i]=select(select(1u,select(0u,2u,y<72u),shadow),0u,background);
}

fn morphology(i:u32,radius:i32,erode:bool,reverse:bool) {
  if(i>=p.w*p.h){return;}
  let center=vec2i(i32(i%p.w),i32(i/p.w));var bits=select(0u,3u,erode);
  for(var y=-radius;y<=radius;y++){
    let rx=select(radius,0,abs(y)==radius);
    for(var x=-rx;x<=rx;x++){
      let q=center+vec2i(x,y);
      if(any(q<vec2i(0)) || any(q>=vec2i(i32(p.w),i32(p.h)))){continue;}
      let j=u32(q.x)+u32(q.y)*p.w;
      var b:u32;
      if(reverse){b=scratch[j];}else{b=mask[j];}
      bits=select(bits|b,bits&b,erode);
    }
  }
  if(reverse){mask[i]=bits;}else{scratch[i]=bits;}
}
@compute @workgroup_size(128) fn erode3(@builtin(global_invocation_id) id:vec3u){morphology(id.x,1,true,false);}
@compute @workgroup_size(128) fn dilate3(@builtin(global_invocation_id) id:vec3u){morphology(id.x,1,false,true);}
@compute @workgroup_size(128) fn dilate5(@builtin(global_invocation_id) id:vec3u){morphology(id.x,2,false,false);}
@compute @workgroup_size(128) fn erode5(@builtin(global_invocation_id) id:vec3u){morphology(id.x,2,true,true);}
