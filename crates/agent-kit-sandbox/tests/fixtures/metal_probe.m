#import <Metal/Metal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
    @autoreleasepool {
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        if (device == nil) {
            fputs("No Metal device available\n", stderr);
            return 77;
        }
        if (argc == 2 && strcmp(argv[1], "--detect") == 0) {
            // Hosted macOS guests can expose a virtual Metal device with a
            // different driver. The confined probe exercises native Apple GPU access.
            if (![device supportsFamily:MTLGPUFamilyApple7]) {
                fprintf(stderr, "Native Apple Silicon Metal unavailable (device: %s)\n",
                        device.name.UTF8String);
                return 77;
            }
            return 0;
        }

        NSString *source = @"#include <metal_stdlib>\n"
                           "using namespace metal;\n"
                           "kernel void probe(device uint *value [[buffer(0)]]) { *value = 42; }";
        NSError *error = nil;
        id<MTLLibrary> library = [device newLibraryWithSource:source options:nil error:&error];
        id<MTLFunction> function = [library newFunctionWithName:@"probe"];
        if (function == nil) {
            fprintf(stderr, "Metal shader unavailable: %s\n",
                    (error.localizedDescription ?: @"probe function missing").UTF8String);
            return 1;
        }
        id<MTLComputePipelineState> pipeline =
            [device newComputePipelineStateWithFunction:function error:&error];
        id<MTLBuffer> buffer = [device newBufferWithLength:sizeof(uint32_t)
                                                 options:MTLResourceStorageModeShared];
        id<MTLCommandQueue> queue = [device newCommandQueue];
        id<MTLCommandBuffer> command = [queue commandBuffer];
        id<MTLComputeCommandEncoder> encoder = [command computeCommandEncoder];
        if (pipeline == nil || buffer == nil || encoder == nil) {
            fputs("Could not prepare Metal compute work\n", stderr);
            return 1;
        }

        uint32_t *value = buffer.contents;
        *value = 0;
        [encoder setComputePipelineState:pipeline];
        [encoder setBuffer:buffer offset:0 atIndex:0];
        [encoder dispatchThreadgroups:MTLSizeMake(1, 1, 1)
                threadsPerThreadgroup:MTLSizeMake(1, 1, 1)];
        [encoder endEncoding];
        [command commit];
        [command waitUntilCompleted];
        if (command.status != MTLCommandBufferStatusCompleted || *value != 42) {
            fputs("Unexpected Metal compute result\n", stderr);
            return 1;
        }
        puts("Metal compute completed");
        return 0;
    }
}
