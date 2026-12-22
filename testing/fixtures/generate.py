"""Regenerate small deterministic ONNX fixtures with onnx 1.23.2. No training required."""
from pathlib import Path
import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper
ROOT=Path(__file__).resolve().parent
def make(name,external):
    data=numpy_helper.from_array(np.array([[[2,2,30,30,.92,0]]],dtype=np.float32),'box_data')
    graph=helper.make_graph([helper.make_node('Identity',['box_data'],['boxes'])],'test_detector',
        [helper.make_tensor_value_info('images',TensorProto.FLOAT,[1,3,32,32])],
        [helper.make_tensor_value_info('boxes',TensorProto.FLOAT,[1,1,6])],[data])
    model=helper.make_model(graph,opset_imports=[helper.make_opsetid('',13)],producer_name='surveillance-test')
    model.ir_version=8
    if external:
        dest=ROOT/'boxes.data'
        if dest.exists():dest.unlink()
        onnx.save_model(model,ROOT/name,save_as_external_data=True,all_tensors_to_one_file=True,
                        location='boxes.data',size_threshold=0)
    else:onnx.save_model(model,ROOT/name)
make('box.onnx',False)
make('external.onnx',True)
