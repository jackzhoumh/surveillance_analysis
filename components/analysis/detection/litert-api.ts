// This separately encrypted entry is evaluated only after a GPU and a model pair are admitted.
import {loadLiteRt, Tensor, unloadLiteRt} from '@litertjs/core';
Object.assign(globalThis, {__deskLiteApi: {loadLiteRt, Tensor, unloadLiteRt}});
