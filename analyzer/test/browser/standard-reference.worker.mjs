// Numerical oracle using the same OpenCV bridge and WASM binary as the offline product.
let runtime;
self.onmessage = async ({data}) => {
  try {
    if (data.setup) {
      const create = self.cvCreate;
      const compiled = await WebAssembly.compile(data.binary);
      runtime = await create({
        locateFile: () => 'embedded-opencv',
        instantiateWasm(imports, ready) {
          const instance = new WebAssembly.Instance(compiled, imports);
          ready(instance, compiled);
          return instance.exports;
        },
      });
      self.postMessage({result: true});
      return;
    }
    const {width, height, op} = data;
    const m = runtime;
    const ctx = m._cv_motion_create(width, height, 25, 240, 55);
    if (!ctx) throw Error('OpenCV reference allocation failed');
    try {
      const size = width * height;
      let result;
      if (op === 'enhance') {
        const offset = m._cv_motion_enhance_ptr(ctx,width,height);
        m.HEAPU8.set(data.pixels, offset);
        if (!m._cv_motion_enhance_rgba(ctx,width,height,data.gamma??150,data.clip??24)) throw Error('OpenCV enhancement failed');
        result = Array.from(m.HEAPU8.subarray(offset,offset+4*size));
      } else if (op === 'foreground') {
        result = [];
        for (const pixels of data.frames) {
          m.HEAPU8.set(pixels,m._cv_motion_rgba_ptr(ctx));
          m._cv_motion_apply(ctx,-1);
          const fg = m._cv_motion_fg_ptr(ctx), dark=m._cv_motion_dark_fg_ptr(ctx);
          result.push(Array.from({length:size},(_,i)=>m.HEAPU8[fg+i]|(m.HEAPU8[dark+i]<<1)));
        }
      } else if (op === 'flow') {
        m.HEAPU8.set(data.previous,m._cv_motion_prev_luma_ptr(ctx));
        m.HEAPU8.set(data.current,m._cv_motion_cur_luma_ptr(ctx));
        if (!m._cv_motion_flow(ctx)) throw Error('OpenCV flow failed');
        const offset=m._cv_motion_flow_ptr(ctx)>>>2;
        const length=2*m._cv_motion_flow_width(ctx)*m._cv_motion_flow_height(ctx);
        result=Array.from(m.HEAPF32.subarray(offset,offset+length));
      } else throw Error('Unknown reference operation');
      self.postMessage({result});
    } finally {m._cv_motion_destroy(ctx);}
  } catch(error){self.postMessage({error:String(error)});}
};
