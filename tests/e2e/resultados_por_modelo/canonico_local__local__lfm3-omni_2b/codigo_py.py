def leer_archivo(ruta):
    try:
        with open(ruta, 'r') as f:
            return f.read()
    except FileNotFoundError:
        return "Error: El archivo no fue encontrado."
    except Exception as e:
        return f"Error: {e}"