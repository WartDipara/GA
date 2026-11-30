from game_automation.kernel.workflow.native_input import NativeAnalysisInput


def prepare_input(store, args):
    return NativeAnalysisInput(store).prepare(args.from_run, args.apk_index, args.abi, args.library)
