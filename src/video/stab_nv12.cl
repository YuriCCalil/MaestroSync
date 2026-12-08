const sampler_t lin = CLK_NORMALIZED_COORDS_FALSE | CLK_ADDRESS_CLAMP_TO_EDGE | CLK_FILTER_LINEAR;
const sampler_t pt  = CLK_NORMALIZED_COORDS_FALSE | CLK_ADDRESS_CLAMP_TO_EDGE | CLK_FILTER_NEAREST;

inline float decode16(float hi, float lo) {
    return (floor(hi * 255.0f + 0.5f) * 256.0f + floor(lo * 255.0f + 0.5f)) / 65535.0f;
}

__kernel void stab_nv12(__write_only image2d_t dst, unsigned int index, __read_only image2d_t src, __read_only image2d_t prm) {
    int2 pos = (int2)(get_global_id(0), get_global_id(1));
    int2 dim = get_image_dim(dst);
    __local float4 coef; // (ca, sa, tx + cx + 0.5, ty + cy + 0.5)

    if (get_local_id(0) == 0 && get_local_id(1) == 0) {
        // NOTE: In FFmpeg program_opencl, `index` is the frame counter (0, 1, 2...), NOT the plane index.
        // Detect Y plane (8x2 CL_R) vs UV plane (4x1 CL_RG) from `prm` width so every frame warps Y and UV identically.
        int isLumaPlane = (get_image_dim(prm).x >= 8);
        float uTx, uTy, uAng, uSc;
        if (isLumaPlane) {
            uTx  = decode16(read_imagef(prm, pt, (int2)(0, 0)).x, read_imagef(prm, pt, (int2)(1, 0)).x);
            uTy  = decode16(read_imagef(prm, pt, (int2)(2, 0)).x, read_imagef(prm, pt, (int2)(3, 0)).x);
            uAng = decode16(read_imagef(prm, pt, (int2)(4, 0)).x, read_imagef(prm, pt, (int2)(5, 0)).x);
            uSc  = decode16(read_imagef(prm, pt, (int2)(6, 0)).x, read_imagef(prm, pt, (int2)(7, 0)).x);
        } else {
            float4 c0 = read_imagef(prm, pt, (int2)(0, 0));
            float4 c1 = read_imagef(prm, pt, (int2)(1, 0));
            float4 c2 = read_imagef(prm, pt, (int2)(2, 0));
            float4 c3 = read_imagef(prm, pt, (int2)(3, 0));
            uTx  = decode16(c0.x, c0.y);
            uTy  = decode16(c1.x, c1.y);
            uAng = decode16(c2.x, c2.y);
            uSc  = decode16(c3.x, c3.y);
        }

        // Ranges: tx,ty in [-0.25, +0.25] of dim; angle in [-0.25, +0.25] rad; invScale in [0.5, 1.0]
        float tx = (uTx - 0.5f) * 0.5f * (float)dim.x;
        float ty = (uTy - 0.5f) * 0.5f * (float)dim.y;
        float angle = (uAng - 0.5f) * 0.5f;
        float invScale = 0.5f + uSc * 0.5f;

        float ca = cos(angle) * invScale;
        float sa = sin(angle) * invScale;
        coef = (float4)(ca, sa, tx + (float)dim.x * 0.5f + 0.5f, ty + (float)dim.y * 0.5f + 0.5f);
    }

    barrier(CLK_LOCAL_MEM_FENCE);
    if (pos.x >= dim.x || pos.y >= dim.y) return;

    float2 rel = convert_float2(pos) - (float2)((float)dim.x * 0.5f, (float)dim.y * 0.5f);
    float2 src_pos = (float2)(
        coef.x * rel.x - coef.y * rel.y + coef.z,
        coef.y * rel.x + coef.x * rel.y + coef.w
    );
    write_imagef(dst, pos, read_imagef(src, lin, src_pos));
}
