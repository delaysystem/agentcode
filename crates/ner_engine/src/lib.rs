//! In-Worker ONNX NER engine.
//!
//! The quantized TinyBERT CoNLL-03 model is embedded at build time, so no
//! network fetch occurs at runtime. Inference runs through `tract` with a plan
//! optimized once per isolate (~0.9 s). All data crosses the C ABI as UTF-8
//! JSON in WebAssembly memory owned by this module.
//!
//! Label ids (CoNLL-03 BIO): 0 O, 1-2 PER, 3-4 ORG, 5-6 LOC, 7-8 MISC.

use std::ffi::{c_char, CString};
use std::io::Cursor;
use std::sync::Arc;
use tract_onnx::prelude::*;

type Runnable = Arc<TypedRunnableModel>;
static mut MODEL: Option<Runnable> = None;

/// The int8 model, embedded so cold start never depends on an external host.
static MODEL_BYTES: &[u8] = include_bytes!("model.onnx");

#[no_mangle]
pub extern "C" fn ner_alloc(len: usize) -> *mut u8 {
    if len == 0 || len > 100_000_000 {
        return std::ptr::null_mut();
    }
    unsafe { std::alloc::alloc_zeroed(std::alloc::Layout::array::<u8>(len).unwrap()) }
}

#[no_mangle]
pub unsafe extern "C" fn ner_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        std::alloc::dealloc(ptr, std::alloc::Layout::array::<u8>(len).unwrap());
    }
}

#[no_mangle]
pub unsafe extern "C" fn ner_free_result(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(CString::from_raw(ptr));
    }
}

unsafe fn read_input(ptr: *const u8, len: usize) -> Result<&'static str, String> {
    if ptr.is_null() || len == 0 {
        return Err("empty input".into());
    }
    std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).map_err(|e| e.to_string())
}

fn result_json(result: Result<String, String>) -> *mut c_char {
    let value = result.unwrap_or_else(|error| {
        format!("{{\"error\":{}}}", serde_json::to_string(&error).unwrap())
    });
    CString::new(value).unwrap().into_raw()
}

/// Parse, optimize, and make the embedded model runnable. Call once per isolate.
#[no_mangle]
pub extern "C" fn ner_init() -> *mut c_char {
    result_json((|| -> Result<String, String> {
        let model = tract_onnx::onnx()
            .model_for_read(&mut Cursor::new(MODEL_BYTES))
            .map_err(|e| format!("read: {}", e))?
            .into_optimized()
            .map_err(|e| format!("optimize: {}", e))?
            .into_runnable()
            .map_err(|e| format!("runnable: {}", e))?;
        unsafe { MODEL = Some(model) };
        Ok("{\"ok\":true}".into())
    })())
}

/// Run token classification. Input JSON: `{input_ids:number[], attention_mask:number[]}`.
/// Output JSON: `{labels:number[]}` (one CoNLL label id per token).
#[no_mangle]
pub unsafe extern "C" fn ner_scan(json_ptr: *const u8, json_len: usize) -> *mut c_char {
    result_json((|| -> Result<String, String> {
        let input: serde_json::Value =
            serde_json::from_str(read_input(json_ptr, json_len)?).map_err(|e| e.to_string())?;
        let ids: Vec<i64> = input["input_ids"].as_array().ok_or("missing input_ids")?
            .iter().map(|v| v.as_i64().unwrap_or(0)).collect();
        let mask: Vec<i64> = input["attention_mask"].as_array().ok_or("missing attention_mask")?
            .iter().map(|v| v.as_i64().unwrap_or(0)).collect();
        let seq = ids.len();
        if seq == 0 || seq > 512 || seq != mask.len() {
            return Err("bad sequence length".into());
        }
        let model = MODEL.as_ref().ok_or("model not initialized")?;
        let tensor = |values: Vec<i64>| -> Result<Tensor, String> {
            Ok(tract_ndarray::Array2::from_shape_vec((1, seq), values)
                .map_err(|e| e.to_string())?.into_tensor().into())
        };
        let outputs = model.run(tvec!(tensor(ids)?.into(), tensor(mask)?.into(), tensor(vec![1i64; seq])?.into()))
            .map_err(|e| format!("run: {}", e))?;
        let logits = outputs[0].to_plain_array_view::<f32>().map_err(|e| e.to_string())?;
        let mut labels = Vec::with_capacity(seq);
        let mut scores = Vec::with_capacity(seq);
        for token in 0..seq {
            let row = logits.slice(tract_ndarray::s![0, token, ..]);
            let mut best = 0usize;
            let mut best_value = f32::NEG_INFINITY;
            let mut max_exp = 0f32;
            let mut total = 0f32;
            for (index, value) in row.iter().enumerate() {
                if *value > best_value {
                    best_value = *value;
                    best = index;
                }
                let exponential = value.exp();
                if exponential > max_exp { max_exp = exponential; }
                total += exponential;
            }
            labels.push(best);
            // Softmax confidence of the winning label, used by the host to
            // decide whether a span needs the model fallback.
            scores.push(max_exp / total);
        }
        Ok(format!("{{\"labels\":{},\"scores\":{}}}",
            serde_json::to_string(&labels).map_err(|e| e.to_string())?,
            serde_json::to_string(&scores).map_err(|e| e.to_string())?))
    })())
}
