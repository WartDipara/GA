def inspect_package(store, args):
    from game_automation.kernel.workflow.factory_engine import inspect_engine

    metadata = inspect_engine(store, args.from_run, args.apk_index)
    result = {
        "source_run": args.from_run,
        "apk_index": args.apk_index,
        "sha256": metadata["sha256"],
        "engine_profile": metadata["engine_profile"],
    }
    store.event(args.from_run, "factory.input.inspected", result)
    return result


def prepare_input(store, args):
    from game_automation.kernel.workflow.native_input import NativeAnalysisInput

    return NativeAnalysisInput(store).prepare(args.from_run, args.apk_index, args.abi, args.library)
